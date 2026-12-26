import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import axios from 'axios';
import {
  PushSubscriptionDocument,
  PushSubscriptionRecord,
} from './schemas/push-subscription.schema';
import {
  VapidConfig,
  buildVapidAuthHeader,
  encryptWebPushPayload,
  generateVapidKeyPair,
  isAllowedPushEndpoint,
  isValidPushKeys,
} from './web-push-crypto';
import {
  getLocalTimeParts,
  isSubscriptionDue,
  pickIndianReminderMessage,
  reminderPersonaName,
  resolveLanguageFromRegion,
} from './push-messages';

export interface SubscribePayload {
  clientId: string;
  clientName?: string;
  timezone?: string;
  region?: string;
  language?: string;
  chatUrl?: string;
  subscription: {
    endpoint: string;
    keys: {
      p256dh: string;
      auth: string;
    };
  };
}

@Injectable()
export class WebPushService {
  private readonly logger = new Logger(WebPushService.name);
  private cachedVapid: VapidConfig | null = null;
  private vapidInitPromise: Promise<VapidConfig | null> | null = null;

  constructor(
    @InjectModel(PushSubscriptionRecord.name)
    private readonly pushModel: Model<PushSubscriptionDocument>,
  ) {}

  async getVapidConfig(): Promise<VapidConfig | null> {
    const envPub = (process.env.VAPID_PUBLIC_KEY || '').trim();
    const envPriv = (process.env.VAPID_PRIVATE_KEY || '').trim();
    const subject = (process.env.VAPID_SUBJECT || 'mailto:support@paidgirls.site').trim();
    if (envPub && envPriv) {
      return { publicKey: envPub, privateKey: envPriv, subject };
    }

    if (this.cachedVapid) {
      return this.cachedVapid;
    }

    if (!this.vapidInitPromise) {
      this.vapidInitPromise = this.loadOrCreateVapidConfig(subject).finally(() => {
        this.vapidInitPromise = null;
      });
    }
    return this.vapidInitPromise;
  }

  private async loadOrCreateVapidConfig(subject: string): Promise<VapidConfig | null> {
    try {
      const col = this.pushModel.db?.collection('web_push_config');
      if (!col) return null;

      const existing = await col.findOne({ _id: 'vapid-keys' as any });
      if (existing?.publicKey && existing?.privateKey) {
        this.cachedVapid = {
          publicKey: String(existing.publicKey),
          privateKey: String(existing.privateKey),
          subject: String(existing.subject || subject),
        };
        return this.cachedVapid;
      }

      const generated = generateVapidKeyPair();
      const res: any = await col.findOneAndUpdate(
        { _id: 'vapid-keys' as any },
        {
          $setOnInsert: {
            publicKey: generated.publicKey,
            privateKey: generated.privateKey,
            subject,
            createdAt: Date.now(),
          },
        },
        { upsert: true, returnDocument: 'after' },
      );
      const doc = res?.value ?? res;
      if (doc?.publicKey && doc?.privateKey) {
        this.cachedVapid = {
          publicKey: String(doc.publicKey),
          privateKey: String(doc.privateKey),
          subject: String(doc.subject || subject),
        };
        this.logger.log('Web Push VAPID keypair auto-initialized in MongoDB (web_push_config)');
        return this.cachedVapid;
      }
      return null;
    } catch (err: any) {
      this.logger.error(`Failed to auto-initialize VAPID keys: ${err?.message || err}`);
      return null;
    }
  }

  async getVapidPublicKey(): Promise<string | null> {
    const config = await this.getVapidConfig();
    return config?.publicKey ?? null;
  }

  async upsertSubscription(body: SubscribePayload): Promise<{ ok: boolean }> {
    const endpoint = (body?.subscription?.endpoint || '').trim();
    const p256dh = (body?.subscription?.keys?.p256dh || '').trim();
    const auth = (body?.subscription?.keys?.auth || '').trim();
    const clientId = (body?.clientId || '').trim().toLowerCase();

    if (!endpoint || !p256dh || !auth || !clientId) {
      return { ok: false };
    }
    if (!isAllowedPushEndpoint(endpoint) || !isValidPushKeys({ p256dh, auth })) {
      return { ok: false };
    }

    const clientName = (body.clientName || clientId).trim();
    const timezone = (body.timezone || 'Asia/Kolkata').trim();
    const chatUrl = (body.chatUrl || '/chat').trim();
    const region = (body.region || '').trim();
    const now = Date.now();
    const activeHour = getLocalTimeParts(timezone, now).hour;
    const setFields: Record<string, unknown> = {
      clientName,
      keys: { p256dh, auth },
      timezone,
      chatUrl,
      lastActiveAt: now,
      activeHour,
      consecutiveFailures: 0,
    };
    if (region) {
      setFields.region = region;
      setFields.language = resolveLanguageFromRegion(region, body.language);
    } else if (body.language) {
      setFields.language = resolveLanguageFromRegion('', body.language);
    }

    await this.pushModel.updateOne(
      { endpoint, clientId },
      {
        $set: setFields,
        $setOnInsert: {
          lastSentAt: 0,
          lastSentLocalDate: '',
          sentCountToday: 0,
        },
      },
      { upsert: true },
    );

    return { ok: true };
  }

  async removeSubscription(endpoint: string, clientId?: string): Promise<{ ok: boolean }> {
    const cleanEndpoint = (endpoint || '').trim();
    if (!cleanEndpoint) return { ok: false };
    const filter: Record<string, string> = { endpoint: cleanEndpoint };
    if (clientId) filter.clientId = clientId.trim().toLowerCase();
    await this.pushModel.deleteMany(filter);
    return { ok: true };
  }

  /**
   * One push to one subscription. `options` (review alerts, 2026-12-26) sets TTL seconds and Urgency; the defaults
   * are the customer reminder values (6 h, normal). gone = 404/410 or an invalid subscription: the caller deletes it.
   */
  async sendOne(
    sub: Pick<PushSubscriptionRecord, 'endpoint' | 'keys'> & { clientId?: string },
    payload: { title: string; body: string; icon?: string; url: string; tag: string; [key: string]: unknown },
    vapid: VapidConfig,
    options: { ttlSeconds?: number; urgency?: 'very-low' | 'low' | 'normal' | 'high' } = {},
  ): Promise<{ ok: boolean; status?: number; gone?: boolean }> {
    if (!isAllowedPushEndpoint(sub.endpoint) || !isValidPushKeys(sub.keys)) {
      this.logger.warn(`Removing invalid push subscription for ${sub.clientId ?? 'operator'}`);
      return { ok: false, gone: true };
    }

    try {
      const encrypted = encryptWebPushPayload(JSON.stringify(payload), sub.keys);
      const authHeader = buildVapidAuthHeader(sub.endpoint, vapid);

      const resp = await axios.post(sub.endpoint, encrypted, {
        headers: {
          Authorization: authHeader,
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          TTL: String(options.ttlSeconds ?? 21600),
          Urgency: options.urgency ?? 'normal',
        },
        timeout: 15_000,
        maxRedirects: 0,
        validateStatus: () => true,
      });

      if (resp.status >= 200 && resp.status < 300) {
        return { ok: true, status: resp.status };
      }
      const gone = resp.status === 404 || resp.status === 410;
      return { ok: false, status: resp.status, gone };
    } catch (error) {
      this.logger.warn(`Push send failed for ${sub.clientId ?? 'operator'}: ${(error as Error)?.message}`);
      return { ok: false };
    }
  }

  async dispatchDueReminders(nowMs = Date.now(), sendLimit = 250, pageSize = 250): Promise<{
    scanned: number;
    sent: number;
    removed: number;
    skipped: number;
  }> {
    const vapid = await this.getVapidConfig();
    if (!vapid) {
      this.logger.warn('Skipping web-push reminder dispatch: VAPID config is unavailable');
      return { scanned: 0, sent: 0, removed: 0, skipped: 0 };
    }

    const SEND_CONCURRENCY = 10;
    const cutoff = nowMs - 6 * 60 * 60 * 1000;
    let scanned = 0;
    let sent = 0;
    let removed = 0;
    let skipped = 0;
    let lastId: unknown = null;

    while (sent < sendLimit) {
      const query: Record<string, unknown> = {
        lastActiveAt: { $lte: cutoff },
        lastSentAt: { $lte: cutoff },
        consecutiveFailures: { $lt: 4 },
      };
      if (lastId !== null) {
        query._id = { $gt: lastId };
      }

      const candidates = await this.pushModel
        .find(query)
        .sort({ _id: 1 })
        .limit(pageSize)
        .lean();

      if (candidates.length === 0) break;
      lastId = candidates[candidates.length - 1]._id;
      scanned += candidates.length;

      let cursor = 0;
      let inFlight = 0;
      const runWorker = async () => {
        while (cursor < candidates.length && sent + inFlight < sendLimit) {
          const sub = candidates[cursor++];
          const { due, local } = isSubscriptionDue(sub, nowMs);
          if (!due) {
            skipped += 1;
            continue;
          }

          inFlight += 1;
          try {
            const lang = resolveLanguageFromRegion(sub.region, sub.language);
            const body = pickIndianReminderMessage(local.hour, lang, reminderPersonaName(sub.clientName, sub.clientId));
            const baseAvatar = String(sub.clientId || '').toLowerCase().replace(/\d+$/g, '');
            const result = await this.sendOne(
              sub,
              {
                title: sub.clientName || sub.clientId,
                body,
                icon: baseAvatar ? `/avatars/${baseAvatar}.jpg` : undefined,
                url: sub.chatUrl || '/chat',
                tag: `chat-${sub.clientId}`,
              },
              vapid,
            );

            if (result.ok) {
              sent += 1;
              const prevToday =
                sub.lastSentLocalDate === local.localDate
                  ? (typeof sub.sentCountToday === 'number' && sub.sentCountToday > 0 ? sub.sentCountToday : 1)
                  : 0;
              await this.pushModel.updateOne(
                { _id: sub._id },
                {
                  $set: {
                    lastSentAt: nowMs,
                    lastSentLocalDate: local.localDate,
                    sentCountToday: prevToday + 1,
                    consecutiveFailures: 0,
                  },
                },
              );
            } else if (result.gone) {
              removed += 1;
              await this.pushModel.deleteOne({ _id: sub._id });
            } else {
              await this.pushModel.updateOne(
                { _id: sub._id },
                { $inc: { consecutiveFailures: 1 } },
              );
            }
          } finally {
            inFlight -= 1;
          }
        }
      };

      const workerCount = Math.min(SEND_CONCURRENCY, Math.max(1, sendLimit - sent));
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

      if (candidates.length < pageSize) break;
    }

    if (sent > 0 || removed > 0) {
      this.logger.log(`web-push reminders: scanned=${scanned} sent=${sent} removed=${removed} skipped=${skipped}`);
    }
    return { scanned, sent, removed, skipped };
  }
}
