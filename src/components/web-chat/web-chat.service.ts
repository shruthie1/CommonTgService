import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import * as crypto from 'crypto';
import { Model } from 'mongoose';
import {
  PAYMENT_PROOF_MODEL,
  PaymentProofRow,
} from '../payment-proofs/schemas/payment-proof.schema';
import { UpiIdService } from '../upi-ids/upi-ids.service';
import { WebChatUser, WebChatUserDocument } from './schemas/web-chat-user.schema';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MIN_PAYMENT_AMOUNT = 30;
const MAX_PAYMENT_AMOUNT = 5000;
const OCR_TIMEOUT_MS = 15_000;

/** Verbatim from tg-platform/apps/tg-aut/src/payments/screenshot/paid-to-us.ts */
export const OUR_PAYEE_NAMES = [
  'Ravva Lakshmi',
  'Lakshmi Stores',
  'Girls Community',
  'Reddy Girl',
  'Shetty Saikumar',
  'Shetty Srinivas',
] as const;

const PAYEE_NAME_FORMS = OUR_PAYEE_NAMES.flatMap((name) => {
  const words = name.toLowerCase().split(' ');
  return [words.join(''), [...words].reverse().join('')];
});

const GEMINI_VISION_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash'] as const;
const GROQ_VISION_MODELS = ['meta-llama/llama-4-scout-17b-16e-instruct'] as const;

const OCR_PROMPT =
  'Analyze this image. Is it an Indian UPI payment screenshot/receipt? ' +
  'Return ONLY a strict JSON object with these exact keys: ' +
  '{"isPaymentReceipt": boolean, "status": "success"|"pending"|"failed"|"unknown", ' +
  '"amount": number|null, "utr": string|null, "txnId": string|null, ' +
  '"payeeUpiId": string|null, "payeeName": string|null, "looksEdited": boolean}. ' +
  'Set looksEdited to true if fonts, alignment, amounts, timestamps, or UI elements appear tampered/photoshopped. ' +
  'No markdown, no commentary, JSON only.';

export interface WebChatStateDto {
  webUserId: string;
  clientId: string;
  stage: string;
  totalPaid: number;
  highestPaid: number;
  callCredits: number;
  linkedMobile?: string;
}

export interface UpsertWebChatStateDto {
  webUserId: string;
  clientId: string;
  stage?: string;
  linkedMobile?: string;
}

export interface VerifyWebChatPaymentDto {
  webUserId: string;
  clientId: string;
  imageBase64: string;
  expectedAmount?: number;
}

export interface ConsumeWebChatCreditDto {
  webUserId: string;
  clientId: string;
}

export interface ConsumeWebChatCreditResult {
  ok: boolean;
  callCredits: number;
}

export type VerifyPaymentDecision =
  | 'accepted'
  | 'not_a_receipt'
  | 'fake_suspected'
  | 'pending_or_failed'
  | 'invalid_amount'
  | 'wrong_payee'
  | 'unreadable'
  | 'duplicate'
  | 'service_unavailable';

export interface VerifyWebChatPaymentResult {
  decision: VerifyPaymentDecision;
  unlockCall: boolean;
  replyText: string;
  amount?: number;
  utrMasked?: string;
  totalPaid?: number;
  highestPaid?: number;
  callCredits?: number;
}

export interface ExtractedReceipt {
  isPaymentReceipt: boolean;
  status: string;
  amount: number | null;
  utr: string | null;
  txnId: string | null;
  payeeUpiId: string | null;
  payeeName: string | null;
  looksEdited: boolean;
}

const VALID_REF_PATTERNS = [
  /^\d{12}$/, // 12-digit RRN
  /^\d{18}$/, // 18-digit Paytm
  /^T\d{20,24}$/, // PhonePe T + 20-24 digits
];

export function normalizePaymentRef(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const cleaned = String(raw).replace(/\s+/g, '').trim().toUpperCase();
  if (!cleaned) return null;
  if (!VALID_REF_PATTERNS.some((re) => re.test(cleaned))) return null;
  if (/^T?0+$/.test(cleaned)) return null;
  if (/(.)\1{7,}/.test(cleaned)) return null;
  return cleaned;
}

export function maskUtrLast4(ref: string | null | undefined): string | undefined {
  if (!ref || typeof ref !== 'string') return undefined;
  const trimmed = ref.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(-4);
}

function normalizePayeeText(value: string | null | undefined): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function matchesOurPayeeName(payeeName: string | null | undefined): boolean {
  const compacted = normalizePayeeText(payeeName);
  if (!compacted) return false;
  return PAYEE_NAME_FORMS.some((form) => compacted.includes(form));
}

function extractLiveUpiIds(doc: unknown): string[] {
  if (!doc || typeof doc !== 'object') return [];
  const ids = new Set<string>();
  for (const [key, value] of Object.entries(doc as Record<string, unknown>)) {
    if (key === '_id' || key === 'updatedAt' || key === 'createdAt') continue;
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (normalized.includes('@')) ids.add(normalized);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') {
          const normalized = item.trim().toLowerCase();
          if (normalized.includes('@')) ids.add(normalized);
        }
      }
    }
  }
  return Array.from(ids);
}

function matchesOurUpiId(
  payeeUpiId: string | null | undefined,
  ownUpiIds: readonly string[],
): boolean {
  const normalized = String(payeeUpiId ?? '').trim().toLowerCase();
  if (!normalized || ownUpiIds.length === 0) return false;
  if (ownUpiIds.includes(normalized)) return true;
  if (!normalized.includes('@')) {
    return ownUpiIds.some((id) => id.split('@')[0] === normalized);
  }
  return false;
}

function isSuccessStatus(status: string | null | undefined): boolean {
  const normalized = String(status ?? '').trim().toLowerCase();
  return ['success', 'succeeded', 'successful', 'completed', 'paid', 'settled', 'done'].includes(
    normalized,
  );
}

function collectProviderKeys(env: NodeJS.ProcessEnv = process.env): {
  gemini: string[];
  groq: string[];
} {
  const geminiSet = new Set<string>();
  for (const key of String(env.GEMINI_API_KEYS ?? '').split(/[,\s]+/)) {
    if (key.trim()) geminiSet.add(key.trim());
  }
  if (env.GEMINI_API_KEY?.trim()) {
    geminiSet.add(env.GEMINI_API_KEY.trim());
  }
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith('GEMINI_KEY_') && value?.trim()) {
      geminiSet.add(value.trim());
    }
  }

  const groqSet = new Set<string>();
  for (const key of String(env.GROQ_API_KEYS ?? '').split(/[,\s]+/)) {
    if (key.trim()) groqSet.add(key.trim());
  }
  if (env.GROQ_API_KEY?.trim()) {
    groqSet.add(env.GROQ_API_KEY.trim());
  }

  return {
    gemini: Array.from(geminiSet),
    groq: Array.from(groqSet),
  };
}

function parseExtractedReceipt(raw: string): ExtractedReceipt | null {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;

  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
    if (typeof parsed.isPaymentReceipt !== 'boolean') return null;

    const rawAmount = parsed.amount;
    let amount: number | null = null;
    if (typeof rawAmount === 'number' && Number.isFinite(rawAmount)) {
      amount = rawAmount;
    } else if (typeof rawAmount === 'string' && rawAmount.trim()) {
      const n = Number(rawAmount.replace(/[^\d.]/g, ''));
      if (Number.isFinite(n)) amount = n;
    }

    return {
      isPaymentReceipt: parsed.isPaymentReceipt,
      status: typeof parsed.status === 'string' ? parsed.status : 'unknown',
      amount,
      utr: typeof parsed.utr === 'string' ? parsed.utr : typeof parsed.utr === 'number' ? String(parsed.utr) : null,
      txnId:
        typeof parsed.txnId === 'string'
          ? parsed.txnId
          : typeof parsed.txnId === 'number'
            ? String(parsed.txnId)
            : null,
      payeeUpiId: typeof parsed.payeeUpiId === 'string' ? parsed.payeeUpiId : null,
      payeeName: typeof parsed.payeeName === 'string' ? parsed.payeeName : null,
      looksEdited: parsed.looksEdited === true,
    };
  } catch {
    return null;
  }
}

@Injectable()
export class WebChatService {
  private readonly logger = new Logger(WebChatService.name);
  private readonly inFlightRefs = new Set<string>();
  private geminiKeyIdx = 0;
  private groqKeyIdx = 0;

  constructor(
    @InjectModel(WebChatUser.name)
    private readonly webChatUserModel: Model<WebChatUserDocument>,
    @InjectModel(PAYMENT_PROOF_MODEL)
    private readonly paymentProofModel: Model<PaymentProofRow>,
    private readonly upiIdService: UpiIdService,
  ) {}

  async getState(webUserId: string, clientId: string): Promise<WebChatStateDto> {
    const normalizedWebUserId = this.requireNonEmpty(webUserId, 'webUserId');
    const normalizedClientId = this.requireNonEmpty(clientId, 'clientId').toLowerCase();

    const doc = await this.webChatUserModel
      .findOne({ webUserId: normalizedWebUserId, clientId: normalizedClientId })
      .lean()
      .exec();

    return {
      webUserId: normalizedWebUserId,
      clientId: normalizedClientId,
      stage: doc?.stage ?? 'chat',
      totalPaid: doc?.totalPaid ?? 0,
      highestPaid: doc?.highestPaid ?? 0,
      callCredits: doc?.callCredits ?? 0,
      linkedMobile: doc?.linkedMobile,
    };
  }

  async upsertState(dto: UpsertWebChatStateDto): Promise<WebChatStateDto> {
    const normalizedWebUserId = this.requireNonEmpty(dto?.webUserId, 'webUserId');
    const normalizedClientId = this.requireNonEmpty(dto?.clientId, 'clientId').toLowerCase();

    const setFields: Record<string, unknown> = {
      lastSeenAt: new Date(),
    };
    const setOnInsertFields: Record<string, unknown> = {
      webUserId: normalizedWebUserId,
      clientId: normalizedClientId,
      totalPaid: 0,
      highestPaid: 0,
      callCredits: 0,
      paidUtrs: [],
      paidImageHashes: [],
    };

    if (typeof dto.stage === 'string' && dto.stage.trim()) {
      setFields.stage = dto.stage.trim();
    } else {
      setOnInsertFields.stage = 'chat';
    }

    if (typeof dto.linkedMobile === 'string' && dto.linkedMobile.trim()) {
      setFields.linkedMobile = dto.linkedMobile.trim();
    }

    const updated = await this.webChatUserModel
      .findOneAndUpdate(
        { webUserId: normalizedWebUserId, clientId: normalizedClientId },
        {
          $set: setFields,
          $setOnInsert: setOnInsertFields,
        },
        { upsert: true, returnDocument: 'after', lean: true },
      )
      .exec();

    return {
      webUserId: normalizedWebUserId,
      clientId: normalizedClientId,
      stage: updated?.stage ?? 'chat',
      totalPaid: updated?.totalPaid ?? 0,
      highestPaid: updated?.highestPaid ?? 0,
      callCredits: updated?.callCredits ?? 0,
      linkedMobile: updated?.linkedMobile,
    };
  }

  async consumeCredit(dto: ConsumeWebChatCreditDto): Promise<ConsumeWebChatCreditResult> {
    const normalizedWebUserId = this.requireNonEmpty(dto?.webUserId, 'webUserId');
    const normalizedClientId = this.requireNonEmpty(dto?.clientId, 'clientId').toLowerCase();

    const updated = await this.webChatUserModel
      .findOneAndUpdate(
        {
          webUserId: normalizedWebUserId,
          clientId: normalizedClientId,
          callCredits: { $gt: 0 },
        },
        {
          $inc: { callCredits: -1 },
          $set: { lastSeenAt: new Date() },
        },
        { new: true, lean: true },
      )
      .exec();

    return {
      ok: Boolean(updated),
      callCredits: updated?.callCredits ?? 0,
    };
  }

  async verifyPayment(dto: VerifyWebChatPaymentDto): Promise<VerifyWebChatPaymentResult> {
    const normalizedWebUserId = this.requireNonEmpty(dto?.webUserId, 'webUserId');
    const normalizedClientId = this.requireNonEmpty(dto?.clientId, 'clientId').toLowerCase();
    const { mimeType, base64Data, buffer } = this.decodeAndValidateImage(dto?.imageBase64);
    const imageSha256 = crypto.createHash('sha256').update(buffer).digest('hex');

    const claimedKeys: string[] = [];
    const claimInFlight = (keys: string[]): boolean => {
      if (keys.some((k) => this.inFlightRefs.has(k))) {
        return false;
      }
      for (const k of keys) {
        this.inFlightRefs.add(k);
        claimedKeys.push(k);
      }
      return true;
    };

    try {
      if (!claimInFlight([`img:${imageSha256}`])) {
        this.logger.warn(
          `[web-chat] verifyPayment duplicate (in-flight image) clientId=${normalizedClientId}`,
        );
        return {
          decision: 'duplicate',
          unlockCall: false,
          replyText:
            'This payment screenshot has already been used. Please share a fresh payment screenshot.',
        };
      }

      // Fast pre-Vision image hash dedupe (0 Vision API calls on re-submitted screenshots).
      const [existingImageWebUser, existingImageProof] = await Promise.all([
        this.webChatUserModel
          .findOne({ paidImageHashes: imageSha256 })
          .select({ _id: 1 })
          .lean()
          .exec(),
        this.paymentProofModel
          .findOne({ servedSha: imageSha256 })
          .select({ _id: 1 })
          .lean()
          .exec(),
      ]);

      if (existingImageWebUser || existingImageProof) {
        this.logger.warn(
          `[web-chat] verifyPayment duplicate (pre-vision imageSha256) clientId=${normalizedClientId}`,
        );
        return {
          decision: 'duplicate',
          unlockCall: false,
          replyText:
            'This payment screenshot has already been used. Please share a fresh payment screenshot.',
        };
      }

      const extracted = await this.extractReceiptViaVision(mimeType, base64Data);
      if (!extracted) {
        this.logger.warn(
          `[web-chat] verifyPayment service_unavailable clientId=${normalizedClientId}`,
        );
        return {
          decision: 'service_unavailable',
          unlockCall: false,
          replyText:
            'I could not verify that right now — tap below to verify quickly on Telegram!',
        };
      }

      if (!extracted.isPaymentReceipt) {
        return {
          decision: 'not_a_receipt',
          unlockCall: false,
          replyText:
            'That does not look like a UPI payment screenshot. Please upload the payment receipt screenshot.',
        };
      }

      if (extracted.looksEdited) {
        this.logger.warn(
          `[web-chat] verifyPayment fake_suspected clientId=${normalizedClientId}`,
        );
        return {
          decision: 'fake_suspected',
          unlockCall: false,
          replyText:
            'This screenshot could not be verified as an original payment receipt. Please send the original unedited receipt.',
        };
      }

      if (!isSuccessStatus(extracted.status)) {
        return {
          decision: 'pending_or_failed',
          unlockCall: false,
          replyText:
            'Your payment appears pending or failed. Please upload a completed payment screenshot.',
        };
      }

      const amount = extracted.amount;
      if (
        amount === null ||
        !Number.isFinite(amount) ||
        amount < MIN_PAYMENT_AMOUNT ||
        amount > MAX_PAYMENT_AMOUNT
      ) {
        return {
          decision: 'invalid_amount',
          unlockCall: false,
          replyText: `Payment amount must be between ₹${MIN_PAYMENT_AMOUNT} and ₹${MAX_PAYMENT_AMOUNT}.`,
        };
      }

      // Payee check against live UPI IDs and known payee names. Positive payee proof is required.
      let ownUpiIds: string[] = [];
      try {
        const upiDoc = await this.upiIdService.findOne();
        ownUpiIds = extractLiveUpiIds(upiDoc);
      } catch {
        this.logger.warn('[web-chat] failed to load live UPI IDs; falling back to payee names');
      }

      const payeeUpiId = extracted.payeeUpiId?.trim().toLowerCase() || '';
      const payeeName = extracted.payeeName?.trim() || '';
      const hasPayeeFields = Boolean(payeeUpiId || payeeName);
      if (!hasPayeeFields) {
        this.logger.warn(
          `[web-chat] verifyPayment unreadable (missing payee) clientId=${normalizedClientId}`,
        );
        return {
          decision: 'unreadable',
          unlockCall: false,
          replyText:
            'I could not read the payee UPI ID or name on that screenshot — please upload the full receipt showing who you paid.',
        };
      }

      const upiMatches = matchesOurUpiId(payeeUpiId, ownUpiIds);
      const nameMatches = matchesOurPayeeName(payeeName);
      const isForeignCompleteVpa =
        Boolean(payeeUpiId) &&
        payeeUpiId.includes('@') &&
        ownUpiIds.length > 0 &&
        !upiMatches;

      if (isForeignCompleteVpa || !(upiMatches || nameMatches)) {
        this.logger.warn(
          `[web-chat] verifyPayment wrong_payee clientId=${normalizedClientId}`,
        );
        return {
          decision: 'wrong_payee',
          unlockCall: false,
          replyText:
            'This payment does not appear to be sent to our UPI ID. Please pay to the UPI shown and share that screenshot.',
        };
      }

      // Canonical UTR / TxnID required and deduped across webChatUsers and read-only paymentProofs.
      const refs = Array.from(
        new Set(
          [normalizePaymentRef(extracted.utr), normalizePaymentRef(extracted.txnId)].filter(
            (ref): ref is string => Boolean(ref),
          ),
        ),
      );
      if (refs.length === 0) {
        this.logger.warn(
          `[web-chat] verifyPayment unreadable (missing UTR/TxnID) clientId=${normalizedClientId}`,
        );
        return {
          decision: 'unreadable',
          unlockCall: false,
          replyText:
            'I could not read the UTR / Transaction ID on that screenshot — please upload the full receipt showing the UTR number.',
        };
      }

      const primaryUtr = refs[0];
      const utrMasked = maskUtrLast4(primaryUtr);

      if (!claimInFlight(refs.map((r) => `ref:${r}`))) {
        this.logger.warn(
          `[web-chat] verifyPayment duplicate (in-flight UTR) clientId=${normalizedClientId} utrLast4=${utrMasked ?? 'none'}`,
        );
        return {
          decision: 'duplicate',
          unlockCall: false,
          replyText:
            'This payment screenshot has already been used. Please share a fresh payment screenshot.',
        };
      }

      const [existingWebUser, existingProof] = await Promise.all([
        this.webChatUserModel
          .findOne({
            $or: [{ paidUtrs: { $in: refs } }, { paidImageHashes: imageSha256 }],
          })
          .select({ _id: 1 })
          .lean()
          .exec(),
        this.paymentProofModel
          .findOne({
            $or: [{ servedRefs: { $in: refs } }, { servedSha: imageSha256 }],
          })
          .select({ _id: 1 })
          .lean()
          .exec(),
      ]);

      if (existingWebUser || existingProof) {
        this.logger.warn(
          `[web-chat] verifyPayment duplicate clientId=${normalizedClientId} utrLast4=${utrMasked ?? 'none'}`,
        );
        return {
          decision: 'duplicate',
          unlockCall: false,
          replyText:
            'This payment screenshot has already been used. Please share a fresh payment screenshot.',
        };
      }

      // Atomically credit the web user; unique indexes on paidUtrs/paidImageHashes close cross-instance TOCTOU races.
      let updated: WebChatUser | null = null;
      try {
        updated = await this.webChatUserModel
          .findOneAndUpdate(
            {
              webUserId: normalizedWebUserId,
              clientId: normalizedClientId,
              paidUtrs: { $nin: refs },
              paidImageHashes: { $ne: imageSha256 },
            },
            {
              $inc: { totalPaid: amount, callCredits: 1 },
              $max: { highestPaid: amount },
              $addToSet: {
                paidImageHashes: imageSha256,
                paidUtrs: { $each: refs },
              },
              $set: { stage: 'paid', lastSeenAt: new Date() },
              $setOnInsert: {
                webUserId: normalizedWebUserId,
                clientId: normalizedClientId,
              },
            },
            { upsert: true, returnDocument: 'after', lean: true },
          )
          .exec();
      } catch (err: any) {
        if (err?.code === 11000) {
          this.logger.warn(
            `[web-chat] verifyPayment duplicate (11000 race) clientId=${normalizedClientId} utrLast4=${utrMasked ?? 'none'}`,
          );
          return {
            decision: 'duplicate',
            unlockCall: false,
            replyText:
              'This payment screenshot has already been used. Please share a fresh payment screenshot.',
          };
        }
        throw err;
      }

      const totalPaid = updated?.totalPaid ?? amount;
      const highestPaid = updated?.highestPaid ?? amount;
      const callCredits = updated?.callCredits ?? 1;

      this.logger.log(
        `[web-chat] verifyPayment accepted clientId=${normalizedClientId} amount=${amount} utrLast4=${utrMasked ?? 'none'}`,
      );

      return {
        decision: 'accepted',
        amount,
        utrMasked,
        totalPaid,
        highestPaid,
        callCredits,
        unlockCall: true,
        replyText: `Payment of ₹${amount} verified! Your call credit is unlocked.`,
      };
    } finally {
      for (const key of claimedKeys) {
        this.inFlightRefs.delete(key);
      }
    }
  }

  private requireNonEmpty(value: unknown, field: string): string {
    if (typeof value !== 'string' || !value.trim()) {
      throw new BadRequestException(`${field} is required`);
    }
    return value.trim();
  }

  private decodeAndValidateImage(imageBase64: unknown): {
    mimeType: string;
    base64Data: string;
    buffer: Buffer;
  } {
    if (typeof imageBase64 !== 'string' || !imageBase64.trim()) {
      throw new BadRequestException('imageBase64 is required');
    }

    let mimeType = 'image/jpeg';
    let rawBase64 = imageBase64.trim();

    const dataUriMatch = rawBase64.match(/^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i);
    if (dataUriMatch) {
      mimeType = dataUriMatch[1].toLowerCase();
      rawBase64 = dataUriMatch[2];
    }

    const cleaned = rawBase64.replace(/\s+/g, '');
    if (!cleaned || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
      throw new BadRequestException('imageBase64 must be valid base64 data');
    }

    const buffer = Buffer.from(cleaned, 'base64');
    if (buffer.length === 0) {
      throw new BadRequestException('imageBase64 decoded to empty payload');
    }
    if (buffer.length > MAX_IMAGE_BYTES) {
      throw new BadRequestException('Image exceeds maximum allowed size of 5 MB');
    }

    return { mimeType, base64Data: cleaned, buffer };
  }

  private async extractReceiptViaVision(
    mimeType: string,
    base64Data: string,
  ): Promise<ExtractedReceipt | null> {
    const keys = collectProviderKeys();
    if (keys.gemini.length === 0 && keys.groq.length === 0) {
      return null;
    }

    for (const model of GEMINI_VISION_MODELS) {
      if (keys.gemini.length === 0) break;
      const key = keys.gemini[this.geminiKeyIdx++ % keys.gemini.length];
      try {
        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            method: 'POST',
            signal: AbortSignal.timeout(OCR_TIMEOUT_MS),
            headers: {
              'x-goog-api-key': key,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              contents: [
                {
                  role: 'user',
                  parts: [
                    { text: OCR_PROMPT },
                    { inline_data: { mime_type: mimeType, data: base64Data } },
                  ],
                },
              ],
              generationConfig: {
                responseMimeType: 'application/json',
                temperature: 0,
                maxOutputTokens: 512,
              },
            }),
          },
        );
        if (!response.ok) continue;
        const data = (await response.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
        };
        const text = (data.candidates?.[0]?.content?.parts ?? [])
          .filter((part) => !part.thought)
          .map((part) => part.text ?? '')
          .join('');
        const parsed = parseExtractedReceipt(text);
        if (parsed) return parsed;
      } catch {
        // Fallback to next model/provider without logging keys or image payloads.
      }
    }

    for (const model of GROQ_VISION_MODELS) {
      if (keys.groq.length === 0) break;
      const key = keys.groq[this.groqKeyIdx++ % keys.groq.length];
      try {
        const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          signal: AbortSignal.timeout(OCR_TIMEOUT_MS),
          headers: {
            Authorization: `Bearer ${key}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            temperature: 0,
            max_tokens: 512,
            response_format: { type: 'json_object' },
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: OCR_PROMPT },
                  {
                    type: 'image_url',
                    image_url: { url: `data:${mimeType};base64,${base64Data}` },
                  },
                ],
              },
            ],
          }),
        });
        if (!response.ok) continue;
        const data = (await response.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const text = String(data.choices?.[0]?.message?.content ?? '');
        const parsed = parseExtractedReceipt(text);
        if (parsed) return parsed;
      } catch {
        // Fallback without logging keys or image payloads.
      }
    }

    return null;
  }
}
