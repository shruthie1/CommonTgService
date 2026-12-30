import * as mongoose from 'mongoose';

/**
 * Read model of `paymentProofs` (owned and written by tg-aut: tg-platform packages/tg-db/src/collections/
 * payment-proofs.repository.ts, one row per analysed payment screenshot, TTL 60 days on createdAt since 2026-12-01, was 7).
 *
 * CMS never creates or alters indexes or the collection: autoIndex / autoCreate are off and no index is declared
 * (tg-aut's ensureIndexes owns them). strict:false keeps every field tg-aut writes (old and new row shapes) and lets
 * the stamp endpoint $set `review` without a schema migration. The only CMS write is `review`.
 */
export const PAYMENT_PROOF_COLLECTION = 'paymentProofs';
export const PAYMENT_PROOF_MODEL = 'PaymentProof';

export type ProofOutcome =
    | 'credited' | 'fraud_ask' | 'fake_blocked' | 'not_ours' | 'not_receipt' | 'over_limit'
    | 'old_time' | 'repeat' | 'cross_client' | 'model_blocked' | 'other';

export interface ProofVerdict {
    outcome?: ProofOutcome | string;
    reasons?: string[];
    payee?: 'ours' | 'persona' | 'foreign' | 'unknown' | string;
    fakeScore?: number | null;
    fakeSignals?: string[];
}

export const REVIEW_DECISIONS = ['fine', 'fake', 'unblocked', 'past'] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

/**
 * The operator's stamp (CMS-owned; tg-aut never writes it). The legacy { state: 'ok', by, at } rows were rewritten to
 * { decision, at } on 2026-11-07 (countDocuments after: 0 rows with review.state or review.by).
 */
export interface ProofReview {
    decision: ReviewDecision;
    at: Date;
}

/** Fields CMS reads. Old rows (before tg-aut wrote proofId / verdict / image / ocr) lack the optional new ones. */
export interface PaymentProofRow {
    _id: mongoose.Types.ObjectId | string;
    chatId: string;
    profile: string;
    clientId: string;
    telegramMsgId: number;
    createdAt: Date;
    amount?: number;
    creditAmount?: number;
    /** sha256 of the exact downloaded bytes (exact re-send detection). */
    imageSha256?: string;
    /** Transaction id as read (tg-aut proof gate); the review model groups rows on it (reused receipts). */
    utr?: string;
    payeeUpiId?: string;
    payeeName?: string;
    /** Printed payment time as read: epochMs only when state 'known'. */
    time?: { state?: string; epochMs?: number };
    decision?: string;
    reasons?: string[];
    servedAt?: Date;
    servedService?: string;
    ask?: { kind?: string; state?: string; reasons?: string[]; blockedAt?: Date; openedAt?: Date; resolvedAt?: Date };
    proofId?: string;
    verdict?: ProofVerdict;
    image?: { host?: string; bytes?: number; mime?: string; sha256?: string; stored?: boolean };
    ocr?: Record<string, unknown>;
    review?: ProofReview;
    /**
     * Chat id tg-aut booked this proof's payment_event row under (web proofs of a linked visitor: the Telegram chat id;
     * 2026-12-29). Absent on old rows and on Telegram proofs: use proofLedgerChatId(), never chatId, for payment_event.
     */
    ledgerChatId?: string;
    /** Credited by hand in tg-chats (CMS payment-uncredit credit(), owner 2026-12-26); 'done' = credited. */
    handCredit?: { state?: 'pending' | 'done' | 'failed'; at?: Date; by?: string; amount?: number };
    /** Uncredit journal (CMS payment-uncredit); any state = the credit is being or was taken back. */
    uncredited?: { state?: 'pending' | 'done' | 'failed' };
}

export const PaymentProofSchema = new mongoose.Schema(
    {
        chatId: String,
        profile: String,
        clientId: String,
        telegramMsgId: Number,
        createdAt: Date,
        proofId: String,
        review: mongoose.Schema.Types.Mixed,
    },
    {
        collection: PAYMENT_PROOF_COLLECTION,
        strict: false,
        versionKey: false,
        autoIndex: false,
        autoCreate: false,
        timestamps: false,
        _id: true,
    },
);
