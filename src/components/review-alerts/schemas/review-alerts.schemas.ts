import * as mongoose from 'mongoose';
import type { AlertLane } from '../review-alerts.rules';

/**
 * Review push alerts (docs/design/2026-12-26-review-push-alerts.md). CMS owns both collections. The service writes
 * through the native collection; these schemas declare the indexes (autoIndex).
 */

/** Operator phones that turned alerts on in Pulse (tg-chats). One row per push endpoint. API key routes only. */
export const OPERATOR_PUSH_SUBSCRIPTION_MODEL = 'OperatorPushSubscription';
export const OPERATOR_PUSH_SUBSCRIPTION_COLLECTION = 'operatorPushSubscriptions';
export interface OperatorPushSubscriptionRow {
    _id?: mongoose.Types.ObjectId;
    endpoint: string;
    keys: { p256dh: string; auth: string };
    createdAt: Date;
    updatedAt: Date;
    lastOkAt?: Date | null;
    consecutiveFailures: number;
}
export const OperatorPushSubscriptionSchema = new mongoose.Schema(
    {
        endpoint: { type: String, required: true },
        keys: { type: Object, required: true },
        createdAt: Date,
        updatedAt: Date,
        lastOkAt: Date,
        consecutiveFailures: { type: Number, default: 0 },
    },
    { collection: OPERATOR_PUSH_SUBSCRIPTION_COLLECTION, versionKey: false, autoIndex: true },
);
OperatorPushSubscriptionSchema.index({ endpoint: 1 }, { unique: true });

/**
 * One alert per chat, lane and IST day (`_id` = chatId:lane:day), or per payment (`_id` = proofId:paid). The unique
 * `_id` is the claim, so two processes or a re-run never send it twice. state: claimed (sending) -> sent | failed (retried up to MAX_SEND_ATTEMPTS) ; dropped = a
 * failed alert whose screenshot no longer qualifies. Kept REVIEW_ALERT_TTL_DAYS on createdAt.
 */
export const REVIEW_ALERT_MODEL = 'ReviewAlert';
export const REVIEW_ALERT_COLLECTION = 'reviewAlerts';
export const REVIEW_ALERT_TTL_DAYS = 60;
export type ReviewAlertState = 'claimed' | 'sent' | 'failed' | 'dropped';
export interface ReviewAlertRow {
    _id: string;
    chatId: string;
    lane: AlertLane;
    day: string;
    clientId: string;
    proofId: string;
    amount: number;
    /** Reason codes (credit), sign labels (block) or the refused reason (`blocked` | `payee_unknown`) behind the alert. */
    reasons: string[];
    state: ReviewAlertState;
    claimToken: string;
    claimedAt: Date;
    attempts: number;
    sentAt?: Date;
    /** Phones that accepted the last send. */
    sentTo?: number;
    /** Sent inside an "N to review" push. */
    summary?: boolean;
    lastError?: string;
    answer: string | null;
    createdAt: Date;
}
export const ReviewAlertSchema = new mongoose.Schema(
    {
        _id: { type: String, required: true },
        chatId: String,
        lane: String,
        day: String,
        clientId: String,
        proofId: String,
        amount: Number,
        reasons: [String],
        state: String,
        claimToken: String,
        claimedAt: Date,
        attempts: Number,
        sentAt: Date,
        sentTo: Number,
        summary: Boolean,
        lastError: String,
        answer: { type: String, default: null },
        createdAt: Date,
    },
    { collection: REVIEW_ALERT_COLLECTION, versionKey: false, autoIndex: true, strict: false },
);
ReviewAlertSchema.index({ createdAt: 1 }, { expireAfterSeconds: REVIEW_ALERT_TTL_DAYS * 24 * 60 * 60 });
ReviewAlertSchema.index({ state: 1, createdAt: 1 });
