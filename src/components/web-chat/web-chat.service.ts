import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { PaymentProofsService } from '../payment-proofs/payment-proofs.service';
import { WebChatUser, WebChatUserDocument } from './schemas/web-chat-user.schema';

export function webChatIdOf(webUserId: string): string {
  return `web_${webUserId.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 48)}`;
}

/**
 * The chat id a web visitor's NEW payments are booked under in payment_event (identity contract 2026-12-29,
 * amendment 1): telegramChatId (proven link) ?? claimedChatId (unproven #tg= claim) ?? web_<webUserId>. Read it only
 * from the server row. Existing payments use the proof's ledgerChatId ?? chatId (proofLedgerChatId): the link can
 * change after a payment.
 */
export function ledgerChatIdOf(doc: { webUserId: string; telegramChatId?: unknown; claimedChatId?: unknown }): string {
  const pick = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  return pick(doc.telegramChatId) || pick(doc.claimedChatId) || webChatIdOf(doc.webUserId);
}

export interface WebChatStateDto {
  webUserId: string;
  clientId: string;
  stage: string;
  totalPaid: number;
  highestPaid: number;
  callCredits: number;
  watchedVideos: number[];
  blocked: boolean;
  linkedMobile?: string;
}

export interface UpsertWebChatStateDto {
  webUserId: string;
  clientId: string;
  stage?: string;
  linkedMobile?: string;
  watchedVideos?: number[];
  /** Web chat funnel step the browser saw. Unknown values are ignored. */
  funnelStep?: string;
}

/** Browser funnel steps and the field that keeps the first time each happened. */
export const WEB_CHAT_FUNNEL_FIELDS: Readonly<Record<string, string>> = Object.freeze({
  opened: 'funnelOpenedAt',
  first_message: 'funnelFirstMessageAt',
  payment_prompt: 'funnelPaymentPromptAt',
});

export function funnelFieldOf(step: unknown): string | undefined {
  if (typeof step !== 'string') return undefined;
  return Object.prototype.hasOwnProperty.call(WEB_CHAT_FUNNEL_FIELDS, step) ? WEB_CHAT_FUNNEL_FIELDS[step] : undefined;
}

export interface ConsumeWebChatCreditDto {
  webUserId: string;
  clientId: string;
}

export interface ConsumeWebChatCreditResult {
  ok: boolean;
  callCredits: number;
}

export interface OperatorWebChatActionDto {
  webUserId: string;
  clientId: string;
  operator: string;
  reason: string;
}

export interface OperatorUncreditWebChatDto extends OperatorWebChatActionDto {
  credits?: number;
  amount?: number;
  block?: boolean;
}

export interface OperatorWebChatActionResult {
  ok: boolean;
  webUserId: string;
  clientId: string;
  blocked: boolean;
  callCredits: number;
  totalPaid: number;
}

@Injectable()
export class WebChatService {
  constructor(
    @InjectModel(WebChatUser.name)
    private readonly webChatUserModel: Model<WebChatUserDocument>,
    @Optional() private readonly paymentProofs?: PaymentProofsService,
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
      watchedVideos: Array.isArray(doc?.watchedVideos) ? doc.watchedVideos : [],
      blocked: Boolean(doc?.blocked),
      linkedMobile: doc?.linkedMobile,
    };
  }

  async upsertState(dto: UpsertWebChatStateDto): Promise<WebChatStateDto> {
    const normalizedWebUserId = this.requireNonEmpty(dto?.webUserId, 'webUserId');
    const normalizedClientId = this.requireNonEmpty(dto?.clientId, 'clientId').toLowerCase();

    const now = new Date();
    const setFields: Record<string, unknown> = {
      webChatId: webChatIdOf(normalizedWebUserId),
      lastSeenAt: now,
    };
    const setOnInsertFields: Record<string, unknown> = {
      webUserId: normalizedWebUserId,
      clientId: normalizedClientId,
      totalPaid: 0,
      highestPaid: 0,
      callCredits: 0,
    };

    if (typeof dto.stage === 'string' && dto.stage.trim()) {
      setFields.stage = dto.stage.trim();
    } else {
      setOnInsertFields.stage = 'chat';
    }

    if (typeof dto.linkedMobile === 'string' && dto.linkedMobile.trim()) {
      setFields.linkedMobile = dto.linkedMobile.trim();
    }

    const cleanWatched = Array.isArray(dto.watchedVideos)
      ? Array.from(
          new Set(
            dto.watchedVideos
              .map((v) => Number(v))
              .filter((n) => Number.isInteger(n) && n > 0),
          ),
        ).slice(0, 50)
      : [];

    const updateDoc: Record<string, unknown> = {
      $set: setFields,
      $setOnInsert: setOnInsertFields,
    };
    if (cleanWatched.length > 0) {
      updateDoc.$addToSet = { watchedVideos: { $each: cleanWatched } };
    } else {
      setOnInsertFields.watchedVideos = [];
    }
    // $min keeps the first time: a repeat or a retry of the same step never moves it.
    const funnelField = funnelFieldOf(dto.funnelStep);
    if (funnelField) {
      updateDoc.$min = { [funnelField]: now };
    }

    const updated = await this.webChatUserModel
      .findOneAndUpdate(
        { webUserId: normalizedWebUserId, clientId: normalizedClientId },
        updateDoc,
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
      watchedVideos: Array.isArray(updated?.watchedVideos) ? updated.watchedVideos : [],
      blocked: Boolean(updated?.blocked),
      linkedMobile: updated?.linkedMobile,
    };
  }

  async consumeCredit(dto: ConsumeWebChatCreditDto): Promise<ConsumeWebChatCreditResult> {
    const normalizedWebUserId = this.requireNonEmpty(dto?.webUserId, 'webUserId');
    const normalizedClientId = this.requireNonEmpty(dto?.clientId, 'clientId').toLowerCase();
    const now = new Date();

    const updated = await this.webChatUserModel
      .findOneAndUpdate(
        {
          webUserId: normalizedWebUserId,
          clientId: normalizedClientId,
          blocked: { $ne: true },
          callCredits: { $gt: 0 },
        },
        {
          $inc: { callCredits: -1 },
          $set: { lastSeenAt: now },
          $min: { firstShowAt: now },
        },
        { new: true, lean: true },
      )
      .exec();

    return {
      ok: Boolean(updated),
      callCredits: updated?.callCredits ?? 0,
    };
  }

  async blockUser(dto: OperatorWebChatActionDto): Promise<OperatorWebChatActionResult> {
    const webUserId = this.requireNonEmpty(dto?.webUserId, 'webUserId');
    const clientId = this.requireNonEmpty(dto?.clientId, 'clientId').toLowerCase();
    const operator = this.requireNonEmpty(dto?.operator, 'operator').slice(0, 64);
    const reason = this.requireNonEmpty(dto?.reason, 'reason').slice(0, 200);
    const now = new Date();

    const webChatId = webChatIdOf(webUserId);
    const updated = await this.webChatUserModel
      .findOneAndUpdate(
        { webUserId, clientId },
        {
          $set: {
            webChatId,
            blocked: true,
            blockedReason: reason,
            blockedAt: now,
            blockedBy: operator,
            lastSeenAt: now,
          },
          $setOnInsert: {
            webUserId,
            clientId,
            stage: 'blocked',
            totalPaid: 0,
            highestPaid: 0,
            callCredits: 0,
            watchedVideos: [],
          },
          $push: {
            auditLog: {
              $each: [{ action: 'block', at: now, operator, reason }],
              $slice: -20,
            },
          },
        },
        { upsert: true, returnDocument: 'after', lean: true },
      )
      .exec();

    await this.paymentProofs?.chatChanged(webChatId);

    return {
      ok: true,
      webUserId,
      clientId,
      blocked: Boolean(updated?.blocked ?? true),
      callCredits: updated?.callCredits ?? 0,
      totalPaid: updated?.totalPaid ?? 0,
    };
  }

  async unblockUser(dto: OperatorWebChatActionDto): Promise<OperatorWebChatActionResult> {
    const webUserId = this.requireNonEmpty(dto?.webUserId, 'webUserId');
    const clientId = this.requireNonEmpty(dto?.clientId, 'clientId').toLowerCase();
    const operator = this.requireNonEmpty(dto?.operator, 'operator').slice(0, 64);
    const reason = this.requireNonEmpty(dto?.reason, 'reason').slice(0, 200);
    const now = new Date();

    const webChatId = webChatIdOf(webUserId);
    const updated = await this.webChatUserModel
      .findOneAndUpdate(
        { webUserId, clientId },
        {
          $set: {
            webChatId,
            blocked: false,
            fakeAttempts: 0,
            unblockedAt: now,
            unblockedBy: operator,
            lastSeenAt: now,
          },
          $unset: {
            blockedReason: '',
            blockedAt: '',
            blockedBy: '',
          },
          $push: {
            auditLog: {
              $each: [{ action: 'unblock', at: now, operator, reason }],
              $slice: -20,
            },
          },
        },
        { returnDocument: 'after', lean: true },
      )
      .exec();

    if (updated) await this.paymentProofs?.chatChanged(webChatId);

    return {
      ok: Boolean(updated),
      webUserId,
      clientId,
      blocked: Boolean(updated?.blocked ?? false),
      callCredits: updated?.callCredits ?? 0,
      totalPaid: updated?.totalPaid ?? 0,
    };
  }

  async uncreditUser(dto: OperatorUncreditWebChatDto): Promise<OperatorWebChatActionResult> {
    const webUserId = this.requireNonEmpty(dto?.webUserId, 'webUserId');
    const clientId = this.requireNonEmpty(dto?.clientId, 'clientId').toLowerCase();
    const operator = this.requireNonEmpty(dto?.operator, 'operator').slice(0, 64);
    const reason = this.requireNonEmpty(dto?.reason, 'reason').slice(0, 200);
    const creditsToRevoke = dto?.credits === undefined ? 1 : Math.max(0, Math.trunc(Number(dto.credits) || 0));
    const amountToRevoke = dto?.amount === undefined ? 0 : Math.max(0, Math.round(Number(dto.amount) || 0));
    const shouldBlock = Boolean(dto?.block);
    const now = new Date();

    const webChatId = webChatIdOf(webUserId);
    const auditEntry = {
      action: 'uncredit',
      at: now,
      operator,
      reason,
      deltaCredits: -creditsToRevoke,
      deltaAmount: -amountToRevoke,
    };
    const pipelineSet: Record<string, unknown> = {
      webChatId,
      callCredits: {
        $max: [0, { $subtract: [{ $ifNull: ['$callCredits', 0] }, creditsToRevoke] }],
      },
      totalPaid: {
        $max: [0, { $subtract: [{ $ifNull: ['$totalPaid', 0] }, amountToRevoke] }],
      },
      lastSeenAt: now,
      auditLog: {
        $slice: [
          { $concatArrays: [{ $ifNull: ['$auditLog', []] }, [auditEntry]] },
          -20,
        ],
      },
    };
    if (shouldBlock) {
      pipelineSet.blocked = true;
      pipelineSet.blockedReason = reason;
      pipelineSet.blockedAt = now;
      pipelineSet.blockedBy = operator;
    }

    const updated = await this.webChatUserModel
      .findOneAndUpdate(
        { webUserId, clientId },
        [{ $set: pipelineSet }] as any,
        { returnDocument: 'after', lean: true },
      )
      .exec();

    if (!updated) {
      return {
        ok: false,
        webUserId,
        clientId,
        blocked: false,
        callCredits: 0,
        totalPaid: 0,
      };
    }

    await this.paymentProofs?.chatChanged(webChatId);

    return {
      ok: true,
      webUserId,
      clientId,
      blocked: Boolean(updated.blocked ?? shouldBlock),
      callCredits: updated.callCredits ?? 0,
      totalPaid: updated.totalPaid ?? 0,
    };
  }

  private requireNonEmpty(value: unknown, field: string): string {
    if (typeof value !== 'string' || !value.trim()) {
      throw new BadRequestException(`${field} is required`);
    }
    return value.trim();
  }
}
