import { createHash } from 'crypto';
import { FAKE_OUTCOMES, isFakeReason } from '../payment-proofs/payment-proofs.classify';
import { amountOf } from './uncredit.plan';

/**
 * Pure rules for Credit (owner 2026-12-26, Pulse "Credit" on a held screenshot): what a normal tg-aut credit leaves
 * behind, so tg-aut and Uncredit read a hand credit exactly like a bot credit. The CMS cannot import tg-platform, so the
 * three builders below mirror tg-platform code. Keep them in step (tests pin the same outputs):
 *   - creditKeyOf      = apps/tg-aut/src/payments/credit-key.ts screenshotCreditKey
 *   - servedRefsOf     = packages/tg-db/src/collections/payment-reference.ts servedRefsOf
 *   - creditPipeline   = packages/tg-db/src/collections/user-data.repository.ts creditPayment (lifetime mode 'add')
 */

/** tg-aut never credits ₹1,000 or more (owner 2026-10-25) and books no payment under ₹15 (recordPaymentAttribution). */
export const CREDIT_MAX_EXCLUSIVE = 1000;
export const CREDIT_MIN = 15;
/** user-data.repository.ts CREDIT_KEY_HISTORY. */
export const CREDIT_KEY_HISTORY = 20;
/** Held outcomes a hand credit may settle: asked for details / a new time, or stopped by a store error. */
export const CREDITABLE_OUTCOMES: ReadonlySet<string> = new Set(['old_time', 'other']);

/** `msg:<id>@<h>`, h = first 10 hex of sha256("<clientId>|<mobile>"); no account known: `msg:<id>`. */
export function creditKeyOf(msgId: number | string, account: { clientId?: string; mobile?: string }): string {
    const clientId = String(account.clientId ?? '').trim();
    const mobile = String(account.mobile ?? '').trim();
    if (!clientId && !mobile) return `msg:${msgId}`;
    const h = createHash('sha256').update(`${clientId}|${mobile}`).digest('hex').slice(0, 10);
    return `msg:${msgId}@${h}`;
}

function normalizeReference(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const u = raw.replace(/[\s\-.:]/g, '').toUpperCase();
    if (u.length < 8 || /[X*•]{3,}/.test(u) || !/\d/.test(u) || !/^[A-Z0-9]+$/.test(u)) return null;
    return u;
}
function isDegenerateReference(ref: string): boolean {
    const digits = ref.replace(/\D/g, '');
    if (new Set(digits).size < 3) return true;
    return /(.)\1{7,}/.test(ref);
}
function isReferenceKey(ref: string): boolean {
    const real = /^\d{12}$/.test(ref) || /^\d{18}$/.test(ref) || /^T?\d{20,22}$/.test(ref)
        || (/^[A-Z0-9]{12,35}$/.test(ref) && /[A-Z]/.test(ref) && /\d/.test(ref) && !/^T\d+$/.test(ref));
    return real && !isDegenerateReference(ref);
}
function paymentReferenceOf(raw: unknown): string | null {
    const u = normalizeReference(raw);
    return u && isReferenceKey(u) ? u : null;
}
function paymentTxnIdOf(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const t = raw.replace(/\s/g, '').toUpperCase();
    return /^T\d{20,24}$/.test(t) && !isDegenerateReference(t) ? t : null;
}
/** The screenshot's UTR and transaction id as claim keys (paymentProofs servedRefs, unique multikey index). */
export function servedRefsOf(c: { utr?: unknown; txnId?: unknown }): string[] {
    const one = (v: unknown) => paymentTxnIdOf(v) ?? paymentReferenceOf(v);
    return [...new Set([one(c.utr), one(c.txnId)].filter((v): v is string => !!v))];
}

/** IST calendar day 'YYYY-MM-DD' (tg-aut user-data-crud todayKey: the stats2 marker and the daily counters). */
export function istDayKey(ms: number): string {
    return new Date(ms + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export interface CreditableProof {
    amount?: unknown;
    creditAmount?: unknown;
    servedAt?: unknown;
    verdict?: { outcome?: unknown; reasons?: unknown; fakeSignals?: unknown } | null;
    reasons?: unknown;
    payeeUpiId?: unknown;
    ask?: { kind?: unknown; reasons?: unknown } | null;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

const upiKey = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, '').split('&')[0].toLowerCase() : '');

/** SAME_PAYMENT_AS_WARNING only repeats the first refusal of the same payment; it is no evidence of its own. */
const WRONG_PAYEE_REASONS: ReadonlySet<string> = new Set(['UPI_NOT_OURS', 'SAME_PAYMENT_AS_WARNING']);

/**
 * The bot asked for proof only because the payee id was missing from our list, and the list has that exact id now
 * (owner 2026-12-30: nidhi2 ₹350 paid to our own Paytm id). Any other reason or image-model signal keeps it a fake.
 */
function refusedForOurOwnId(p: CreditableProof, outcome: string, reasons: string[], ourUpiIds: readonly string[]): boolean {
    const payee = upiKey(p.payeeUpiId);
    return outcome === 'fraud_ask' && payee.includes('@') && reasons.includes('UPI_NOT_OURS')
        && reasons.every((r) => WRONG_PAYEE_REASONS.has(r)) && !strings(p.verdict?.fakeSignals).length
        && ourUpiIds.some((id) => upiKey(id) === payee);
}

/** Outcomes the owner may overrule after checking the bank (confirmGenuine): the bot asked for proof, or blocked the user. */
const OVERRULABLE_OUTCOMES: ReadonlySet<string> = new Set(['fraud_ask', 'fake_blocked']);

/**
 * Why this proof may not be hand-credited, or null. Already credited and the user checks (blocked, fake mark) are the
 * service's; this is the screenshot alone: a fake verdict or fake reason, an outcome that is not a hold, the amount.
 */
export function creditRefusal(p: CreditableProof, ourUpiIds: readonly string[] = [], confirmGenuine = false): { code: string; message: string } | null {
    const outcome = typeof p.verdict?.outcome === 'string' ? p.verdict.outcome : p.ask?.kind === 'fraud' ? 'fraud_ask' : p.ask?.kind === 'old_time' ? 'old_time' : 'other';
    const reasons = [...strings(p.verdict?.reasons), ...strings(p.reasons), ...strings(p.ask?.reasons)];
    const genuine = refusedForOurOwnId(p, outcome, reasons, ourUpiIds) || (confirmGenuine && OVERRULABLE_OUTCOMES.has(outcome));
    if (!genuine && (FAKE_OUTCOMES.has(outcome) || reasons.some(isFakeReason))) {
        return { code: 'fake_verdict', message: 'the bot judged this screenshot fake: not credited' };
    }
    if (!genuine && !CREDITABLE_OUTCOMES.has(outcome)) {
        return { code: 'not_held', message: `this screenshot was not held for a check (bot outcome ${outcome}): not credited` };
    }
    const raw = Number(p.amount);
    if (!Number.isFinite(raw) || raw <= 0) return { code: 'amount_missing', message: 'no amount was read from this screenshot: not credited' };
    if (raw >= CREDIT_MAX_EXCLUSIVE) return { code: 'over_limit', message: 'a payment of ₹1,000 or more is never credited' };
    if (Math.floor(raw) < CREDIT_MIN) return { code: 'amount_too_small', message: `a payment under ₹${CREDIT_MIN} is never credited` };
    return null;
}

/** The amount booked: whole rupees, as payment_event stores it (and as Uncredit's payment_void matches it). */
export function creditAmountOf(p: Pick<CreditableProof, 'amount'>): number {
    return Math.floor(amountOf(p.amount));
}

/**
 * userData credit, the tg-db creditPayment pipeline with lifetime mode 'add' (a gate-identified credit), plus
 * highestPayAmount raised to the payment: tg-aut's ladder caps a balance at the demo band (ladder.ts ladderState), so
 * without it a ₹300 hand credit would buy only the demo. Uncredit takes all of it back (uncredit.plan planUncredit).
 * A key already in creditKeys changes nothing (the bot or an earlier try booked it).
 */
export function creditPipeline(key: string, amount: number, now: number): Record<string, unknown>[] {
    return [
        { $set: { __seen: { $in: [{ $literal: key }, { $ifNull: ['$creditKeys', []] }] } } },
        {
            $set: {
                payAmount: { $cond: ['$__seen', { $ifNull: ['$payAmount', 0] }, { $max: [{ $ifNull: ['$payAmount', 0] }, amount] }] },
                highestPayAmount: { $cond: ['$__seen', '$highestPayAmount', { $max: [{ $ifNull: ['$highestPayAmount', 0] }, amount] }] },
                lifetimePaid: { $cond: ['$__seen', { $ifNull: ['$lifetimePaid', 0] }, { $add: [{ $ifNull: ['$lifetimePaid', 0] }, amount] }] },
                lifetimeCredits: { $cond: ['$__seen', { $ifNull: ['$lifetimeCredits', 0] }, { $add: [{ $ifNull: ['$lifetimeCredits', 0] }, 1] }] },
                firstPaidAt: { $ifNull: ['$firstPaidAt', now] },
                lastPaidAt: { $cond: ['$__seen', { $ifNull: ['$lastPaidAt', now] }, now] },
                creditKeys: {
                    $cond: ['$__seen', '$creditKeys',
                        { $slice: [{ $concatArrays: [{ $ifNull: ['$creditKeys', []] }, { $literal: [key] }] }, -CREDIT_KEY_HISTORY] }],
                },
            },
        },
        { $unset: '__seen' },
    ];
}

/** tg-db stats.repository markDailyPaid: stats2 day marker (paid today), returned pre-image decides the day's payer. */
export function dailyPaidPipeline(dayKey: string, amount: number): Record<string, unknown>[] {
    return [{
        $set: {
            payAmount: { $max: [{ $ifNull: ['$payAmount', 0] }, amount] },
            dailyPaidCountedAt: dayKey,
            dailyRevenueCounted: { $cond: [{ $eq: ['$dailyPaidCountedAt', dayKey] }, { $max: [{ $ifNull: ['$dailyRevenueCounted', 0] }, amount] }, amount] },
        },
    }];
}

/**
 * Postgres, one statement: the payment_event row tg-aut's sink writes for a screenshot credit (source 'screenshot',
 * ts = the proof's servedAt so Uncredit's payment_void finds it, mobile = the account that counts the payer, proof_id),
 * plus the day's counters the sink adds (daily_client payers/revenue, daily_mobile payers; namespace 'tg-aut').
 * Refused when the chat is fake-marked; 'already' when this proof has a counted row (a retry).
 * $1 chat, $2 client, $3 persona, $4 amount, $5 mobile (null), $6 proof id, $7 ts, $8 payers (0|1).
 */
export const HAND_CREDIT_SQL = `
WITH guard AS (
    SELECT NOT EXISTS (SELECT 1 FROM payment_event x WHERE x.chat_id = $1 AND x.is_fake) AS clean,
           EXISTS (SELECT 1 FROM payment_event x WHERE x.chat_id = $1 AND x.proof_id = $6 AND x.voided_at IS NULL AND x.amount > 0) AS dup
), ins AS (
    INSERT INTO payment_event (ts, chat_id, client_id, persona_id, amount, source, mobile, proof_id)
    SELECT $7::timestamptz, $1, $2, $3, $4::integer, 'screenshot', $5::text, $6 FROM guard WHERE clean AND NOT dup
    RETURNING id, (ts AT TIME ZONE 'Asia/Kolkata')::date AS day
), dc AS (
    INSERT INTO daily_client (day, client_id, namespace, payers, revenue)
    SELECT day, $2, 'tg-aut', $8::integer, $4::integer FROM ins
    ON CONFLICT (day, client_id, namespace) DO UPDATE
       SET payers = daily_client.payers + EXCLUDED.payers, revenue = daily_client.revenue + EXCLUDED.revenue
    RETURNING 1
), dm AS (
    INSERT INTO daily_mobile (day, client_id, namespace, mobile, profile, payers)
    SELECT day, $2, 'tg-aut', $5::text, $3, $8::integer FROM ins WHERE $5::text IS NOT NULL AND $8::integer > 0
    ON CONFLICT (day, client_id, namespace, mobile) DO UPDATE
       SET payers = daily_mobile.payers + EXCLUDED.payers, profile = COALESCE(daily_mobile.profile, EXCLUDED.profile)
    RETURNING 1
)
SELECT CASE WHEN NOT g.clean THEN 'fake_marked' WHEN g.dup THEN 'already' ELSE 'inserted' END AS status,
       (SELECT id::text FROM ins) AS payment_id, (SELECT day::text FROM ins) AS day,
       (SELECT count(*) FROM dc)::integer AS daily_client, (SELECT count(*) FROM dm)::integer AS daily_mobile
  FROM guard g`;
