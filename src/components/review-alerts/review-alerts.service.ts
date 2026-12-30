import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { randomUUID } from 'crypto';
import { WebPushService } from '../web-push/web-push.service';
import { isAllowedPushEndpoint, isValidPushKeys } from '../web-push/web-push-crypto';
import { PaymentProofsService } from '../payment-proofs/payment-proofs.service';
import { PAYMENT_PROOF_MODEL } from '../payment-proofs/schemas/payment-proof.schema';
import { PROOF_MAX_AGE_MS } from '../payment-uncredit/payment-uncredit.service';
import {
    ALERT_FRESH_MS, AlertCandidate, AlertLane, PushPayload, SUMMARY_WINDOW_MS, alertPayload, callKeyOf, handCreditAt, owedCallCredits,
    pickBlockAlerts, pickCreditAlerts, pickNoCallAlerts, pickPaidAlerts, pickRefusedAlerts, rankAlerts, splitForSummary, summaryPayload,
} from './review-alerts.rules';
import {
    OPERATOR_PUSH_SUBSCRIPTION_MODEL, OperatorPushSubscriptionRow, REVIEW_ALERT_MODEL, ReviewAlertRow,
} from './schemas/review-alerts.schemas';

/** The native collection calls this service makes (the tests run them against an in-memory copy). */
export interface Col {
    findOne(filter: object, options?: object): Promise<any>;
    find(filter: object, options?: object): { toArray(): Promise<any[]> };
    insertOne(doc: object): Promise<unknown>;
    updateOne(filter: object, update: object, options?: object): Promise<{ matchedCount: number; modifiedCount: number }>;
    deleteOne(filter: object): Promise<unknown>;
    countDocuments(filter: object): Promise<number>;
}

/** Job lease row in controlPlaneJobRuns (one row, reused every minute). */
export const REVIEW_ALERTS_LEASE_ID = 'review-alerts';
/** A run is a few reads and a few pushes (15 s timeout each); the lease outlives it with margin. */
export const REVIEW_ALERTS_LEASE_MS = 3 * 60_000;
/** A claim this old was left by a process that died mid-send: it may be retried. */
export const STALE_CLAIM_MS = 5 * 60_000;
/** Sends per alert before it is given up (retry each minute, then stop). */
export const MAX_SEND_ATTEMPTS = 5;
/** Lanes that always get their own push: never folded into "N to review" nor counted toward it. */
const OWN_PUSH_LANES: AlertLane[] = ['paid', 'nocall'];
/** Push TTL (the alert expires after 1 hour) and urgency (wakes a sleeping phone). */
export const ALERT_PUSH_TTL_SECONDS = 3600;

export interface SubscribeBody { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }
export interface RunResult {
    skipped?: 'no_subscription' | 'lease_held' | 'nothing_new' | 'no_vapid';
    picked?: number;
    claimed?: number;
    sent?: number;
    failed?: number;
    summary?: number;
    dropped?: number;
}

const isDuplicateKey = (e: unknown) => (e as { code?: number })?.code === 11000;
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/**
 * Review push alerts to operator phones (docs/design/2026-12-26-review-push-alerts.md): "Credit it?" (held), "Block it?",
 * "Paid", "Check this payment" and "No call yet".
 * runOnce() is the CMS minute job: one cheap subscription check, a lease so one process runs, a newest-screenshot and an
 * unseen-hand-credit read, and the rules over the cached payment-proofs window only when something is new or due.
 */
@Injectable()
export class ReviewAlertsService {
    private readonly logger = new Logger(ReviewAlertsService.name);
    private readonly owner = `${process.env.HOSTNAME || 'cms'}:${process.pid}`;
    private seenUpTo = 0;
    /** Done hand credits of the last ALERT_FRESH_MS the last finished run saw (a new one makes the job look). */
    private seenHandCredits: unknown[] = [];
    lanes: AlertLane[] = ['block'];
    private nextDueAt: number | null = null;

    constructor(
        @InjectModel(OPERATOR_PUSH_SUBSCRIPTION_MODEL) private readonly subModel: Model<any>,
        @InjectModel(REVIEW_ALERT_MODEL) private readonly alertModel: Model<any>,
        @InjectModel(PAYMENT_PROOF_MODEL) private readonly proofModel: Model<any>,
        private readonly webPush: WebPushService,
        private readonly proofs: PaymentProofsService,
    ) {}

    private get subs(): Col { return this.subModel.collection as unknown as Col; }
    private get alerts(): Col { return this.alertModel.collection as unknown as Col; }
    private get proofRows(): Col { return this.proofModel.collection as unknown as Col; }
    private get runs(): Col { return this.alertModel.db.collection('controlPlaneJobRuns') as unknown as Col; }

    async publicKey(): Promise<{ publicKey: string | null }> {
        return { publicKey: await this.webPush.getVapidPublicKey() };
    }

    async subscribe(body: SubscribeBody, now = Date.now()): Promise<{ ok: true }> {
        const endpoint = str(body?.endpoint);
        const keys = { p256dh: str(body?.keys?.p256dh), auth: str(body?.keys?.auth) };
        if (!endpoint || !isAllowedPushEndpoint(endpoint) || !isValidPushKeys(keys)) throw new BadRequestException('endpoint and keys must be a browser push subscription');
        await this.subs.updateOne(
            { endpoint },
            { $set: { keys, updatedAt: new Date(now), consecutiveFailures: 0 }, $setOnInsert: { endpoint, createdAt: new Date(now) } },
            { upsert: true },
        );
        return { ok: true };
    }

    async unsubscribe(body: { endpoint?: unknown }): Promise<{ ok: true }> {
        const endpoint = str(body?.endpoint);
        if (!endpoint) throw new BadRequestException('endpoint is required');
        await this.subs.deleteOne({ endpoint });
        return { ok: true };
    }

    /** One test push to that subscription only. */
    async test(body: { endpoint?: unknown }, now = Date.now()): Promise<{ ok: boolean }> {
        const endpoint = str(body?.endpoint);
        if (!endpoint) throw new BadRequestException('endpoint is required');
        const sub = await this.subs.findOne({ endpoint });
        if (!sub) return { ok: false };
        const vapid = await this.webPush.getVapidConfig();
        if (!vapid) return { ok: false };
        const ok = await this.sendTo(sub, {
            type: 'review-alert', lane: 'block', title: 'Review alerts are on', body: 'This is a test alert', url: '/review', tag: 'review:test',
        }, vapid, now);
        return { ok };
    }

    /** The minute job. With no subscription it makes one read and stops. */
    async runOnce(now = Date.now()): Promise<RunResult> {
        const any = await this.subs.findOne({}, { projection: { _id: 1 } });
        if (!any) return { skipped: 'no_subscription' };
        const token = await this.claimLease(now);
        if (!token) return { skipped: 'lease_held' };
        try {
            return await this.tick(now);
        } finally {
            await this.runs.updateOne(
                { _id: REVIEW_ALERTS_LEASE_ID, claimToken: token },
                { $set: { leaseExpiresAt: new Date(0), lastRunAt: new Date(now) }, $unset: { leaseOwner: '' } },
            );
        }
    }

    private async claimLease(now: number): Promise<string | null> {
        const claimToken = randomUUID();
        const set = { leaseOwner: this.owner, leaseExpiresAt: new Date(now + REVIEW_ALERTS_LEASE_MS), startedAt: new Date(now), claimToken };
        const r = await this.runs.updateOne(
            { _id: REVIEW_ALERTS_LEASE_ID, $or: [{ leaseExpiresAt: { $lt: new Date(now) } }, { leaseExpiresAt: { $exists: false } }] },
            { $set: set },
        );
        if (r.modifiedCount === 1) return claimToken;
        try {
            await this.runs.insertOne({ _id: REVIEW_ALERTS_LEASE_ID, ...set });
            return claimToken;
        } catch (e) {
            if (isDuplicateKey(e)) return null;
            throw e;
        }
    }

    /** Failed sends, and claims left by a dead process, still worth a retry. */
    private retryFilter(now: number): object {
        return {
            createdAt: { $gte: new Date(now - ALERT_FRESH_MS) },
            attempts: { $lt: MAX_SEND_ATTEMPTS },
            $or: [{ state: 'failed' }, { state: 'claimed', claimedAt: { $lt: new Date(now - STALE_CLAIM_MS) } }],
        };
    }

    private async tick(now: number): Promise<RunResult> {
        const newest = await this.proofRows.findOne({}, { sort: { createdAt: -1 }, projection: { createdAt: 1 } });
        const newestMs = newest?.createdAt ? new Date(newest.createdAt).getTime() : 0;
        // A hand credit changes no createdAt: it is found by its own time (createdAt bound: credit refuses older proofs).
        const newHandCredit = await this.proofRows.findOne(
            {
                createdAt: { $gte: new Date(now - PROOF_MAX_AGE_MS) }, 'handCredit.state': 'done',
                'handCredit.at': { $gte: new Date(now - ALERT_FRESH_MS) }, _id: { $nin: this.seenHandCredits },
            },
            { projection: { _id: 1 } },
        );
        const retryable: { _id: string }[] = await this.alerts.find(this.retryFilter(now), { projection: { _id: 1 } }).toArray();
        const fresh = newestMs > this.seenUpTo || !!newHandCredit;
        const due = this.nextDueAt !== null && this.nextDueAt <= now;
        if (!fresh && !due && !retryable.length) return { skipped: 'nothing_new' };

        const vapid = await this.webPush.getVapidConfig();
        if (!vapid) {
            this.logger.warn('review-alert kind=no_vapid: VAPID config is unavailable');
            return { skipped: 'no_vapid' };
        }
        const snap = await this.proofs.alertSnapshot(now);
        // Moved forward only after the run finished: a run that throws looks again next minute.
        let seen = this.seenUpTo;
        for (const x of snap.items) {
            const t = new Date(x.row.createdAt).getTime();
            if (Number.isFinite(t) && t > seen) seen = t;
        }
        const credit = this.lanes.includes('credit') ? pickCreditAlerts(snap.items, snap.users, now, snap.marked) : { due: [], nextDueAt: null };
        const refused = pickRefusedAlerts(snap.items, snap.users, now);
        const owed = owedCallCredits(snap.items, snap.users, now, snap.marked);
        const noCall = pickNoCallAlerts(owed, owed.length ? await this.proofs.callStamps(owed.map((x) => ({ chatId: String(x.row.chatId), profile: String(x.row.profile) }))) : new Map(), now);
        const waits = [credit.nextDueAt, refused.nextDueAt, noCall.nextDueAt].filter((t): t is number => t !== null);
        this.nextDueAt = waits.length ? Math.min(...waits) : null;
        const seenHandCredits = snap.items.filter((x) => { const at = handCreditAt(x); return at !== null && now - at <= ALERT_FRESH_MS; }).map((x) => x.row._id);
        const picks = rankAlerts([
            ...credit.due, ...refused.due, ...pickBlockAlerts(snap.check, snap.items, now), ...pickPaidAlerts(snap.items, now), ...noCall.due,
        ]);

        const pickKeys = new Set(picks.map((p) => p.key));
        let dropped = 0;
        for (const r of retryable) {
            if (pickKeys.has(r._id)) continue;
            const res = await this.alerts.updateOne({ _id: r._id, ...this.retryFilter(now) }, { $set: { state: 'dropped' } });
            dropped += res.modifiedCount;
        }

        const token = randomUUID();
        const claimed: AlertCandidate[] = [];
        for (const p of picks) if (await this.claim(p, token, now)) claimed.push(p);
        const result: RunResult = { picked: picks.length, claimed: claimed.length, sent: 0, failed: 0, summary: 0, dropped };
        if (!claimed.length) {
            this.seenUpTo = seen;
            this.seenHandCredits = seenHandCredits;
            return result;
        }

        // A payment (paid, nocall) always gets its own push: it is neither folded into "N to review" nor counted toward it.
        const own = claimed.filter((c) => OWN_PUSH_LANES.includes(c.lane));
        const toReview = claimed.filter((c) => !OWN_PUSH_LANES.includes(c.lane));
        const recentSingles = await this.alerts.countDocuments({ state: 'sent', lane: { $nin: OWN_PUSH_LANES }, summary: { $ne: true }, sentAt: { $gte: new Date(now - SUMMARY_WINDOW_MS) } });
        const { singles, summary } = splitForSummary(toReview, recentSingles);
        for (const c of [...own, ...singles]) await this.finish([c], await this.sendToAll(alertPayload(c), vapid, now), token, now, false, result);
        if (summary.length) {
            result.summary = summary.length;
            await this.finish(summary, await this.sendToAll(summaryPayload(summary), vapid, now), token, now, true, result);
        }
        this.seenUpTo = seen;
        this.seenHandCredits = seenHandCredits;
        return result;
    }

    /**
     * Claim `c` for this run: insert its chatId:lane:day row, or take over a failed send, a dead process's claim, a
     * dropped row, or a sent row with a lower amount. Atomic per row, so two processes never both win.
     */
    private async claim(c: AlertCandidate, claimToken: string, now: number): Promise<boolean> {
        const set = {
            chatId: c.chatId, lane: c.lane, day: c.day, clientId: c.clientId, proofId: c.proofId, amount: c.amount,
            reasons: c.reasons, state: 'claimed', claimToken, claimedAt: new Date(now),
        };
        const r = await this.alerts.updateOne(
            {
                _id: c.key,
                $or: [
                    { state: 'failed', attempts: { $lt: MAX_SEND_ATTEMPTS } },
                    { state: 'claimed', claimedAt: { $lt: new Date(now - STALE_CLAIM_MS) }, attempts: { $lt: MAX_SEND_ATTEMPTS } },
                    { state: 'dropped' },
                    { state: 'sent', amount: { $lt: c.amount } },
                ],
            },
            { $set: set },
        );
        if (r.modifiedCount === 1) return true;
        try {
            const row: ReviewAlertRow = { _id: c.key, ...set, state: 'claimed', attempts: 0, answer: null, createdAt: new Date(now) };
            await this.alerts.insertOne(row);
            return true;
        } catch (e) {
            if (isDuplicateKey(e)) return false;
            throw e;
        }
    }

    private async finish(list: AlertCandidate[], sent: { ok: number; total: number }, token: string, now: number, summary: boolean, result: RunResult): Promise<void> {
        for (const c of list) {
            if (sent.ok > 0) {
                await this.alerts.updateOne({ _id: c.key, claimToken: token }, { $set: { state: 'sent', sentAt: new Date(now), sentTo: sent.ok, summary, attempts: 0 } });
                result.sent! += 1;
                this.logger.log(`review-alert kind=sent lane=${c.lane} chat=****${c.chatId.slice(-4)} day=${c.day} amount=${c.amount} phones=${sent.ok}/${sent.total}${summary ? ' summary=1' : ''}`);
            } else {
                await this.alerts.updateOne({ _id: c.key, claimToken: token }, { $set: { state: 'failed', lastError: sent.total ? 'every phone failed' : 'no phone' }, $inc: { attempts: 1 } });
                result.failed! += 1;
                this.logger.error(`review-alert kind=all_failed lane=${c.lane} chat=****${c.chatId.slice(-4)} day=${c.day} phones=0/${sent.total}`);
            }
        }
    }

    private async sendToAll(payload: PushPayload, vapid: NonNullable<Awaited<ReturnType<WebPushService['getVapidConfig']>>>, now: number): Promise<{ ok: number; total: number }> {
        const subs: OperatorPushSubscriptionRow[] = await this.subs.find({}).toArray();
        // Together: one push takes at most one 15 s timeout, however many phones are slow, so a run stays well inside STALE_CLAIM_MS.
        const oks = await Promise.all(subs.map((sub) => this.sendTo(sub, payload, vapid, now)));
        return { ok: oks.filter(Boolean).length, total: subs.length };
    }

    /** One push; a gone subscription (404/410/invalid) is deleted, a failure counted. */
    private async sendTo(sub: OperatorPushSubscriptionRow, payload: PushPayload, vapid: NonNullable<Awaited<ReturnType<WebPushService['getVapidConfig']>>>, now: number): Promise<boolean> {
        const res = await this.webPush.sendOne(sub, { ...payload }, vapid, { ttlSeconds: ALERT_PUSH_TTL_SECONDS, urgency: 'high' });
        if (res.ok) {
            await this.subs.updateOne({ _id: sub._id }, { $set: { lastOkAt: new Date(now), consecutiveFailures: 0 } });
            return true;
        }
        if (res.gone) {
            await this.subs.deleteOne({ _id: sub._id });
            this.logger.warn(`review-alert kind=subscription_gone status=${res.status ?? '-'}`);
        } else {
            await this.subs.updateOne({ _id: sub._id }, { $inc: { consecutiveFailures: 1 } });
        }
        return false;
    }
}
