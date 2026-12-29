import { PaymentProofRow } from './schemas/payment-proof.schema';
import { REVIEW_FAKE_SCORE, ReviewItem, ReviewOptions, ReviewStamp, istDay, normUtr } from './payment-proofs.classify';
import { FakeSign, FakeSignKey, HumanAnswer, countAnswers, fakeChance, fakeCutoff } from './payment-proofs.fake-chance';

/**
 * Payments review views (tg-chats redesign phase 1, owner approved 2026-11-07). Pure; reads only what tg-aut and the
 * operator already recorded. Input: rows already run through classify + buildReviewModel (repeat, reusedFrom,
 * baseRisk are set there) and the userData rows of the chats.
 *
 *  - check  ("Check these"): one entry per chat, not marked fake, with a credited unreviewed proof that has a real
 *           fake signal or is high value (non-repeat credit over alwaysAmount, or the IST day's top dailyTarget by
 *           baseRisk). Measured 11-03..11-07: payer name alone 0/15 precision and weak siblings (own re-sends, failed
 *           payment, no real reference, impossible reference) 0.32, so neither counts as a fake signal.
 *  - muted  ("Fake & muted"): one entry per chat with fakePaymentAt or a canReply 0 row that has proofs in the
 *           window, plus every marked chat. Source = operator mark, payment-check fraud block (open fraud ask with
 *           blockedAt) or unknown (abuse cheatCount bans and ops blocks record nothing; cheatCount is reset to 0).
 *  - refused ("Refused"): one entry per uncredited proof that passes every genuine check and was not credited later
 *           in the chat within 24 h (kind genuine), plus, from 2026-12-30, one per payment the bot called fake (kind
 *           fake, see RefusedKind), whatever other view shows the chat.
 *  - check also takes a chat whose details-page ask (`ask.kind` 'old_time': proof-gate holdAsk / MODEL_DOUBT / re-send
 *           ask, e.g. NO_UTR_VELOCITY on a ₹350 / ₹600 no-UTR receipt) is still open ASK_UNANSWERED_MS after it
 *           opened, when the chat had credits before the ask (owner 2026-11-23): those earlier credits get a second
 *           look. A stamp older than the overdue time does not count for such a chat. The ask counts as answered when
 *           tg-aut resolved it or the chat (any persona) was credited after it opened, and the reason goes. `asks` reports each asked chat's decision (logged).
 *
 * A chat is in one view only: muted, else check, else refused (kind genuine; a fake refusal shows beside the other views). Every entry carries `stamp`: the operator's latest
 * stamp when every proof its card shows is stamped (check: history, muted: evidence or else all its proofs, refused:
 * the proof), else null. The service hides stamped entries (and marked chats with no proof left, which cannot be
 * stamped) unless includeReviewed=1; see isHiddenEntry.
 */

/** Reason codes that prove the receipt itself was tampered with (exact codes or prefixes). */
const REAL_FAKE_CODES: ReadonlySet<string> = new Set([
    'PERSONA_PAYEE', 'LAXMI_PAYEE', 'UPI_NOT_OURS', 'FAKE_TEXT', 'EDITED_PICTURE', 'AI_WATERMARK', 'DATE_IN_FUTURE',
]);
const REAL_FAKE_PREFIXES = ['LLM_FAKE_', 'FUTURE_', 'DISCLAIMER_', 'BLOCKLIST_', 'UTR_REUSED'];

export function isRealFakeReason(code: string): boolean {
    return REAL_FAKE_CODES.has(code) || REAL_FAKE_PREFIXES.some((p) => code.startsWith(p));
}

/** Codes that say the picture itself is made up or edited; the other real fake codes can come from a misread. */
const HARD_FAKE_CODES: ReadonlySet<string> = new Set(['LAXMI_PAYEE', 'FAKE_TEXT', 'EDITED_PICTURE', 'AI_WATERMARK']);
const isHardFakeReason = (code: string) => HARD_FAKE_CODES.has(code) || code.startsWith('DISCLAIMER_') || code.startsWith('BLOCKLIST_');

export interface FakePaymentHistoryEntry {
    action: 'mark' | 'unmark' | 'unmute';
    by: string;
    reason: string;
    at: Date | string;
    proofIds: string[];
    /** unmute only: what muted the chat (fraud_block | unknown). */
    source?: string;
}

/** One userData row (one persona of one chat): only the fields the views read. */
export interface ChatUser {
    chatId: string;
    profile: string;
    clientId?: string;
    username?: string;
    /** Display name: userData.username when it is a first name (no Telegram handle), else null. Set by the service. */
    name?: string | null;
    canReply?: number;
    payAmount?: number;
    cheatCount?: number;
    fakePaymentAt?: Date | string | null;
    fakePaymentBy?: string;
    fakePaymentReason?: string;
    fakePaymentPrev?: { payAmount?: number; canReply?: number };
    fakePaymentProofIds?: string[];
    fakePaymentHistory?: FakePaymentHistoryEntry[];
}

/** A proof as a card: enough for the list row, the thumbnail (clientHost added by the service) and Open chat. */
export interface ProofCard {
    _id: string;
    proofId: string;
    clientId: string;
    chatId: string;
    profile: string;
    telegramMsgId: number;
    createdAt: string;
    amount: number | null;
    outcome: string;
    reasons: string[];
    fakeScore: number | null;
    credited: boolean;
    reviewed: boolean;
    legacy: boolean;
    image: PaymentProofRow['image'] | null;
    clientHost?: string | null;
}

/** `asked`: a details-page ask of the chat is unanswered (proofId = the asked screenshot). */
export interface CheckReason { kind: 'fake' | 'high' | 'asked'; label: string; proofId: string }

/**
 * Why a check entry is listed: `fake` = fakeChance reached fakeCutoff, else `large` (high value / top risk), else
 * `details` (details page not sent), else `weak` (some sign, below the line).
 */
export type CheckGroup = 'fake' | 'large' | 'details' | 'weak';

export interface CheckEntry {
    chatId: string;
    username: string | null;
    name: string | null;
    clients: string[];
    personas: string[];
    reasons: CheckReason[];
    fakeSignal: boolean;
    highValue: boolean;
    group: CheckGroup;
    /** 0..1, and the line it is compared with (lower for more ₹). See payment-proofs.fake-chance. */
    fakeChance: number;
    fakeCutoff: number;
    /** Non-repeat proofs of the chat, oldest first (repeated equal amounts stand out). */
    history: ProofCard[];
    totalCredited: number;
    unreviewedCredited: number;
    /** Credited, not yet reviewed: what "Looks fine" marks. */
    pendingProofIds: string[];
    reviewedCount: number;
    reviewed: boolean;
    muted: boolean;
    marked: boolean;
    stamp: ReviewStamp | null;
}

export type MuteSource = 'operator_mark' | 'fraud_block' | 'unknown';

export interface MutedEntry {
    chatId: string;
    username: string | null;
    name: string | null;
    clients: string[];
    personas: { profile: string; clientId: string | null; canReply: number | null }[];
    source: MuteSource;
    at: string | null;
    by: string | null;
    reason: string | null;
    reasonCodes: string[];
    evidence: ProofCard[];
    creditedAmount: number;
    /** canReply before the operator mark (fakePaymentPrev), null when not marked or not recorded. */
    preMarkCanReply: number | null;
    /** Some proof of the chat carries its own fake sign (real code, fake score, image model, reused from another chat). */
    ownFakeSign: boolean;
    /** Paid real money and no own fake sign anywhere: probably muted by mistake. */
    likelyWrong: boolean;
    history: FakePaymentHistoryEntry[];
    stamp: ReviewStamp | null;
    /** A marked chat with no proof left in the window: nothing to stamp. */
    noProofs: boolean;
}

/**
 * Why a refused proof is listed (additive 2026-12-30, owner: "loosen the filters so we can get this in TG Chats"):
 * `genuine` = refused but passes every genuine check (the rule below, unchanged); `fake` = the bot called it fake (asked
 * for proof, blocked, or the image model refused it), one entry per payment. Genuine payments wrongly called fake
 * (nidhi2 ₹350 UPI_NOT_OURS, ramya1 ₹150 PERSONA_PAYEE + UPI_NOT_OURS, ramya2 ₹350 UTR_REUSED_OTHER_AMOUNT) were in no
 * list before: real fake codes fail looksGenuine, and their chats were blocked or in check.
 */
export type RefusedKind = 'genuine' | 'fake';

export interface RefusedEntry extends ProofCard {
    username: string | null;
    name: string | null;
    refusedReason: string;
    stamp: ReviewStamp | null;
    kind: RefusedKind;
    /** The chat is blocked now: canReply 0 on a persona, or marked fake. Unblock lifts it (and the Telegram block). */
    blocked: boolean;
    /** The payment check of this screenshot blocked the user (ask.blockedAt), whether or not it was lifted since. */
    blockedByBot: boolean;
}

/** Hidden unless includeReviewed=1: stamped, or a marked chat with no proof to stamp. */
export function isHiddenEntry(e: { stamp: ReviewStamp | null; noProofs?: boolean }): boolean {
    return e.stamp !== null || e.noProofs === true;
}

/**
 * Check entries whose newest screenshot is from today IST (or a clock a little ahead): the tg-chats nav badge number
 * (reviewModel rangeCount('check', entries, 'today')). Entries with no dated card do not count.
 */
export function checkTodayCount(entries: Array<{ history: Array<{ createdAt: string }> }>, now: number): number {
    const today = istDay(now);
    return entries.filter((e) => {
        const latest = e.history.reduce<string | null>((a, c) => (c.createdAt && (!a || c.createdAt > a) ? c.createdAt : a), null);
        const t = latest ? Date.parse(latest) : NaN;
        return Number.isFinite(t) && istDay(t) >= today;
    }).length;
}

/**
 * One chat with a details-page ask in the window and what the check view did with it: flagged (in check, to review),
 * stamped (in check, reviewed after the ask went unanswered), waiting (open, not yet ASK_UNANSWERED_MS old), no_credits
 * (overdue but nothing credited before it), muted (the muted view shows the chat), answered (every ask resolved, or a
 * credit of the chat came after it).
 */
export type AskDecisionKind = 'flagged' | 'stamped' | 'waiting' | 'no_credits' | 'muted' | 'answered';
export interface AskDecision {
    chatId: string;
    decision: AskDecisionKind;
    /** The overdue open asks (flagged / stamped / no_credits / muted), else the open (waiting) or all (answered) ones. */
    askProofIds: string[];
    reasons: string[];
    /** Credited proofs before the first overdue ask, and their ₹. */
    earlier: number;
    earlierAmount: number;
}

export interface ReviewViews { check: CheckEntry[]; muted: MutedEntry[]; refused: RefusedEntry[]; asks: AskDecision[] }
export const REVIEW_VIEWS = ['check', 'muted', 'refused'] as const;
export type ReviewView = (typeof REVIEW_VIEWS)[number];

const MIN_MS = 60_000;
const DAY_MS = 24 * 60 * MIN_MS;
/**
 * A details-page ask still open this long after it opened is "not sent". Measured 2026-11-23 over the 7-day window: the
 * 14 answered old_time asks came 0.2 to 54.5 min after the ask (p50 1.9, p90 20.1); the 47 open ones were all 587+ min old.
 */
export const ASK_UNANSWERED_MS = 60 * MIN_MS;
const isDetailsAsk = (x: ReviewItem) => x.row.ask?.kind === 'old_time';
const askOpenedMs = (x: ReviewItem) => {
    const t = x.row.ask?.openedAt ? new Date(x.row.ask.openedAt).getTime() : NaN;
    return Number.isFinite(t) ? t : msOf(x.row);
};
/** A refused receipt printed more than this before it arrived is not "looks genuine". */
const FRESH_MS = 30 * MIN_MS;
/** Printed a little after arrival is clock skew, not a future-dated fake (tg-aut excuses neighbour time zones). */
const SKEW_MS = 5 * MIN_MS;

/**
 * Refused for a reason that is not a doubt about authenticity: not a finished payment, a fixed rule (₹1,000+), or
 * already credited on another client. These are never "looks genuine".
 */
const NOT_A_MISSED_CREDIT_OUTCOMES: ReadonlySet<string> = new Set(['not_receipt', 'over_limit', 'cross_client', 'not_ours', 'repeat']);
export const NOT_A_MISSED_CREDIT_CODES: ReadonlySet<string> = new Set([
    'FAILED_PAYMENT_TO_SCREEN', 'FAILED_PAYMENT', 'NOT_FINISHED', 'STATUS_UNCLEAR', 'NO_AMOUNT', 'OVER_1000', 'NOT_PAID_TO_US',
]);

/** Outcomes where the bot called the screenshot fake: the `fake` refused entries. */
const FAKE_REFUSAL_OUTCOMES: ReadonlySet<string> = new Set(['fraud_ask', 'fake_blocked', 'model_blocked']);

const REFUSED_LABELS: Record<string, string> = {
    fraud_ask: 'Payment check asked for proof', fake_blocked: 'Blocked as fake', not_ours: 'Not paid to us',
    not_receipt: 'Not a finished receipt', over_limit: 'Over the ₹1,000 limit', old_time: 'Old payment time',
    cross_client: 'Sent on another client', model_blocked: 'Image model blocked it', other: 'Not credited',
};

const msOf = (r: PaymentProofRow) => new Date(r.createdAt).getTime();
const shaOf = (r: PaymentProofRow): string | null => {
    const s = r.imageSha256 || r.image?.sha256;
    return typeof s === 'string' && s ? s : null;
};
const iso = (v: unknown): string | null => {
    if (v === null || v === undefined || v === '') return null;
    const t = new Date(v as string).getTime();
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const uniqSorted = (xs: (string | undefined | null)[]) => [...new Set(xs.filter((x): x is string => !!x))].sort();
/** The latest stamp when every proof is stamped, else null (also for none). */
const stampOfAll = (xs: ReviewItem[]): ReviewStamp | null =>
    xs.length && xs.every((x) => x.c.stamp) ? xs.map((x) => x.c.stamp!).sort((a, b) => (a.at < b.at ? 1 : -1))[0] : null;

export function proofCard({ row, c }: ReviewItem): ProofCard {
    return {
        _id: String(row._id), proofId: c.proofId, clientId: String(row.clientId), chatId: String(row.chatId),
        profile: String(row.profile), telegramMsgId: row.telegramMsgId, createdAt: new Date(row.createdAt).toISOString(),
        amount: c.amount, outcome: String(c.outcome), reasons: c.reasons, fakeScore: c.fakeScore, credited: c.credited,
        reviewed: c.reviewed, legacy: c.legacy, image: row.image ?? null,
    };
}

export function buildViews(items: ReviewItem[], users: Map<string, ChatUser[]>, options: ReviewOptions, now: number = Date.now()): ReviewViews {
    const asc = [...items].sort((a, b) => msOf(a.row) - msOf(b.row) || (String(a.row._id) < String(b.row._id) ? -1 : 1));
    const byChat = new Map<string, ReviewItem[]>();
    const shaFirstChat = new Map<string, string>();
    const shaCount = new Map<string, number>();
    for (const x of asc) {
        const chat = String(x.row.chatId);
        byChat.set(chat, [...(byChat.get(chat) ?? []), x]);
        const sha = shaOf(x.row);
        if (sha) {
            if (!shaFirstChat.has(sha)) shaFirstChat.set(sha, chat);
            shaCount.set(sha, (shaCount.get(sha) ?? 0) + 1);
        }
    }
    const fromOtherChat = (x: ReviewItem) => {
        const sha = shaOf(x.row);
        return !!sha && shaFirstChat.get(sha) !== String(x.row.chatId);
    };
    const marked = (chat: string) => (users.get(chat) ?? []).some((u) => !!u.fakePaymentAt);
    const muted = (chat: string) => (users.get(chat) ?? []).some((u) => u.canReply === 0);
    const usernameOf = (chat: string) => (users.get(chat) ?? []).map((u) => u.username).find((s) => !!s) ?? null;
    const nameOf = (chat: string) => (users.get(chat) ?? []).map((u) => u.name).find((s) => !!s) ?? null;
    /** In the muted view (which wins over check and refused). */
    const inMuted = (chat: string) => marked(chat) || (muted(chat) && (byChat.get(chat)?.length ?? 0) > 0);

    /** Credited proofs per transaction ID, oldest first. */
    const creditedById = new Map<string, ReviewItem[]>();
    for (const x of asc) {
        const utr = x.c.credited ? normUtr(x.row.utr) : null;
        if (utr) creditedById.set(utr, [...(creditedById.get(utr) ?? []), x]);
    }
    const creditsOfId = (x: ReviewItem) => creditedById.get(normUtr(x.row.utr) ?? '') ?? [];
    /** The ID was credited in a chat other than this one. */
    const creditedElsewhere = (x: ReviewItem) => creditsOfId(x).some((y) => String(y.row.chatId) !== String(x.row.chatId));
    /** The ID was already credited with another amount in this chat, whatever the first upload of that ID got. */
    const creditedOtherAmountBefore = (x: ReviewItem) => creditsOfId(x).some((y) => y !== x && String(y.row.chatId) === String(x.row.chatId)
        && +new Date(y.row.createdAt) < +new Date(x.row.createdAt) && y.c.amount !== x.c.amount);

    /** This proof's own fake signs; empty = none. */
    const ownSigns = (x: ReviewItem): FakeSign[] => {
        const out: FakeSign[] = [];
        const codes = x.c.reasons.filter(isRealFakeReason);
        if (codes.length) out.push({ key: codes.some(isHardFakeReason) ? 'own_hard' : 'own_code', label: `Fake sign: ${codes.join(', ')}` });
        if (x.c.fakeScore !== null && x.c.fakeScore >= REVIEW_FAKE_SCORE) out.push({ key: 'model', label: `Fake score ${x.c.fakeScore}`, chance: Math.min(x.c.fakeScore, 95) / 100 });
        const signals = Array.isArray(x.row.verdict?.fakeSignals) ? x.row.verdict!.fakeSignals!.filter((s) => typeof s === 'string' && s) : [];
        if (signals.length) out.push({ key: 'model', label: `Image model: ${signals.slice(0, 3).join(', ')}` });
        const from = x.c.reusedFrom;
        if (from && from.chatId !== String(x.row.chatId)) out.push({ key: creditedElsewhere(x) ? 'id_credited_elsewhere' : 'id_seen_elsewhere', label: 'Reused UTR of another chat' });
        else if (from && from.amount !== null && from.amount !== x.c.amount) out.push({ key: creditedOtherAmountBefore(x) ? 'amount_changed' : 'amount_misread', label: `Edited copy of an earlier receipt (₹${from.amount} before)` });
        if (fromOtherChat(x)) out.push({ key: 'image_elsewhere', label: 'Same image as another chat' });
        return out;
    };
    const isFine = (x: ReviewItem) => x.c.stamp?.decision === 'fine' || x.c.stamp?.decision === 'unblocked';
    /** An edited or made-up picture, or a changed copy of ANOTHER chat's receipt (a copy of its own can be a misread). */
    const isHardSibling = (f: ReviewItem) => f.c.reasons.some(isHardFakeReason)
        || (!!f.c.reusedFrom && f.c.reusedFrom.chatId !== String(f.row.chatId) && f.c.reasons.some((c) => c.startsWith('UTR_REUSED')));
    /** A sibling's real tamper evidence, as the code list for the label (null = weak or none). */
    const siblingTamper = (x: ReviewItem, f: ReviewItem): string | null => {
        // A person already looked at it and said fine: it must not flag the chat's next payment.
        if (f === x || isFine(f)) return null;
        // The edited copy of x itself says nothing about x, the genuine original (owner 2026-11-04).
        if (f.c.reusedFrom && f.c.reusedFrom.proofId === x.c.proofId) return null;
        const codes = f.c.reasons.filter(isRealFakeReason);
        if (codes.length) return codes.join(', ');
        if (f.c.outcome === 'cross_client' && f.c.reasons.includes('SAME_FILE') && fromOtherChat(f)) return 'same file as another chat';
        return null;
    };
    const fakeReasons = (x: ReviewItem): FakeSign[] => {
        const out = ownSigns(x);
        const list = byChat.get(String(x.row.chatId)) ?? [];
        const bad = list.map((f) => ({ f, codes: siblingTamper(x, f) })).filter((s): s is { f: ReviewItem; codes: string } => s.codes !== null);
        if (bad.length) {
            const hard = bad.find((s) => isHardSibling(s.f));
            out.push({ key: hard ? 'sibling_hard' : 'sibling_soft', label: `Chat sent a fake receipt: ${(hard ?? bad[0]).codes}` });
        }
        // The credited receipt's ID sent again in this chat with other amounts. By ID: a copy's reusedFrom is the FIRST
        // upload, which is often an earlier uncredited one.
        const utr = normUtr(x.row.utr);
        const amounts = new Set(list.filter((f) => !!utr && f !== x && !f.c.credited && !isFine(f) && normUtr(f.row.utr) === utr && !!f.c.amount && f.c.amount !== x.c.amount)
            .map((f) => f.c.amount));
        if (amounts.size > 1) out.push({ key: 'edited_copies', label: 'Fake sign: UTR_REUSED_OTHER_AMOUNT' });
        return out;
    };

    // Per credited proof: fake signs, over the amount line, and the day's top-N by baseRisk among the rest.
    const fake = new Map<ReviewItem, FakeSign[]>();
    const over = new Set<ReviewItem>();
    const topN = new Set<ReviewItem>();
    const days = new Map<string, ReviewItem[]>();
    for (const x of asc) {
        if (!x.c.credited) continue;
        const f = fakeReasons(x);
        if (f.length) fake.set(x, f);
        if (!x.c.repeat && x.c.amount !== null && x.c.amount > options.alwaysAmount) over.add(x);
        const d = istDay(msOf(x.row));
        days.set(d, [...(days.get(d) ?? []), x]);
    }
    for (const list of days.values()) {
        const slots = Math.max(0, options.dailyTarget - list.filter((x) => fake.has(x)).length);
        list.filter((x) => !fake.has(x) && !over.has(x) && (x.c.amount ?? 0) >= options.minAmount && x.c.baseRisk >= options.riskFloor)
            .sort((a, b) => b.c.baseRisk - a.c.baseRisk || (b.c.amount ?? 0) - (a.c.amount ?? 0) || (String(b.row._id) < String(a.row._id) ? -1 : 1))
            .slice(0, slots)
            .forEach((x) => topN.add(x));
    }

    // Details page asked, not sent: per chat with an old_time ask in the window.
    const asks: AskDecision[] = [];
    /** chat -> the overdue open asks and the time they became overdue (the latest). Only chats with earlier credits. */
    const overdue = new Map<string, { rows: ReviewItem[]; dueMs: number }>();
    for (const [chat, list] of byChat) {
        const asked = list.filter(isDetailsAsk);
        if (!asked.length) continue;
        // tg-aut closes only the one ask a details page answers, and a plain credit closes no old_time ask: an ask is
        // answered when the chat (any persona) was credited after it opened (review 2026-11-23).
        const creditedAfter = (t: number) => list.some((y) => y.c.credited && msOf(y.row) > t);
        const open = asked.filter((x) => x.row.ask?.state === 'open' && !creditedAfter(askOpenedMs(x)));
        const late = open.filter((x) => now - askOpenedMs(x) >= ASK_UNANSWERED_MS);
        const firstLate = late.length ? Math.min(...late.map((x) => msOf(x.row))) : null;
        const earlier = firstLate === null ? [] : list.filter((x) => x.c.credited && msOf(x.row) < firstLate);
        const shown = late.length ? late : open.length ? open : asked;
        const decisionOf = (): AskDecisionKind => {
            if (!open.length) return 'answered';
            if (!late.length) return 'waiting';
            if (inMuted(chat)) return 'muted';
            return earlier.length ? 'flagged' : 'no_credits';
        };
        const decision = decisionOf();
        if (decision === 'flagged') overdue.set(chat, { rows: late, dueMs: Math.max(...late.map((x) => askOpenedMs(x) + ASK_UNANSWERED_MS)) });
        asks.push({
            chatId: chat, decision, askProofIds: shown.map((x) => x.c.proofId),
            reasons: uniqSorted(shown.flatMap((x) => x.row.ask?.reasons ?? [])),
            earlier: earlier.length, earlierAmount: earlier.reduce((s, x) => s + (x.c.amount ?? 0), 0),
        });
    }

    // What people answered, per kind of sign (see payment-proofs.fake-chance). Marks by the payment check do not count.
    const signsOf = (xs: ReviewItem[]) => xs.flatMap((x) => fake.get(x) ?? []);
    const answers: HumanAnswer[] = [];
    for (const [chat, list] of byChat) {
        const credited = list.filter((x) => x.c.credited);
        const keys = new Set<FakeSignKey>(signsOf(credited).map((s) => s.key));
        if (!keys.size) continue;
        const mark = (users.get(chat) ?? []).find((u) => !!u.fakePaymentAt);
        if (mark) {
            if (mark.fakePaymentBy && !mark.fakePaymentBy.startsWith('system:')) answers.push({ fake: true, keys });
        } else if (credited.every(isFine)) answers.push({ fake: false, keys });
    }
    const learned = countAnswers(answers);

    const check: CheckEntry[] = [];
    for (const [chat, list] of byChat) {
        if (inMuted(chat)) continue;
        const asked = overdue.get(chat);
        /** Reviewed for this entry: stamped, and for an unanswered ask only by a stamp from after it went overdue. */
        const reviewedHere = (x: ReviewItem) => x.c.reviewed && (!asked || new Date(x.c.stamp!.at).getTime() >= asked.dueMs);
        const creditedRows = list.filter((x) => x.c.credited);
        const pending = creditedRows.filter((x) => !reviewedHere(x));
        const reasons: CheckReason[] = [];
        // Every credited proof, stamped or not: a stamped chat is still an entry (hidden by default), and a new
        // unstamped screenshot in it brings it back.
        for (const x of creditedRows) {
            for (const { label } of fake.get(x) ?? []) reasons.push({ kind: 'fake', label, proofId: x.c.proofId });
            if (over.has(x)) reasons.push({ kind: 'high', label: `High value: ₹${x.c.amount} (over ₹${options.alwaysAmount})`, proofId: x.c.proofId });
            else if (topN.has(x)) reasons.push({ kind: 'high', label: `Top risk today: ${x.c.baseReasons.join('; ')}`, proofId: x.c.proofId });
        }
        for (const x of asked?.rows ?? []) {
            const why = (x.row.ask?.reasons ?? []).filter((r) => typeof r === 'string' && r).join(', ');
            reasons.push({ kind: 'asked', label: why ? `Details page asked, not sent: ${why}` : 'Details page asked, not sent', proofId: x.c.proofId });
        }
        if (!reasons.length) continue;
        const sum = (xs: ReviewItem[]) => xs.reduce((s, x) => s + x.c.atRiskAmount, 0);
        const reviewedCount = creditedRows.filter(reviewedHere).length;
        const history = list.filter((x) => x.c.credited || !x.c.repeat);
        // Judge what is still to review; a fully reviewed chat is judged on all its credits.
        const judged = pending.length ? pending : creditedRows;
        const ownIds = judged.every((x) => !!normUtr(x.row.utr) && !x.c.reusedFrom && !creditedElsewhere(x));
        const chance = fakeChance(signsOf(judged), learned, ownIds);
        const cutoff = fakeCutoff(sum(judged));
        const group: CheckGroup = chance >= cutoff ? 'fake'
            : reasons.some((r) => r.kind === 'high') ? 'large' : asked ? 'details' : 'weak';
        check.push({
            chatId: chat,
            username: usernameOf(chat),
            name: nameOf(chat),
            clients: uniqSorted(list.map((x) => String(x.row.clientId))),
            personas: uniqSorted(list.map((x) => String(x.row.profile))),
            reasons,
            fakeSignal: reasons.some((r) => r.kind === 'fake'),
            highValue: reasons.some((r) => r.kind === 'high'),
            group,
            fakeChance: chance,
            fakeCutoff: cutoff,
            history: history.map(proofCard),
            totalCredited: sum(creditedRows),
            unreviewedCredited: sum(pending),
            pendingProofIds: pending.map((x) => x.c.proofId),
            reviewedCount,
            reviewed: reviewedCount > 0,
            muted: muted(chat),
            marked: false,
            stamp: history.every(reviewedHere) ? stampOfAll(history) : null,
        });
        if (asked && history.every(reviewedHere)) {
            const d = asks.find((a) => a.chatId === chat);
            if (d) d.decision = 'stamped';
        }
    }
    check.sort((a, b) => Number(b.group === 'fake') - Number(a.group === 'fake') || Number(b.fakeSignal) - Number(a.fakeSignal) || b.unreviewedCredited - a.unreviewedCredited || (a.chatId < b.chatId ? -1 : 1));

    const mutedEntries: MutedEntry[] = [];
    for (const [chat, rows] of users) {
        const list = byChat.get(chat) ?? [];
        const isMarked = marked(chat);
        if (!isMarked && !(muted(chat) && list.length)) continue;
        const creditedRows = list.filter((x) => x.c.credited);
        const creditedAmount = creditedRows.reduce((s, x) => s + x.c.atRiskAmount, 0);
        const ownFakeSign = list.some((x) => ownSigns(x).length > 0);
        const blocks = list.filter((x) => x.row.ask?.kind === 'fraud' && x.row.ask.state === 'open' && !!x.row.ask.blockedAt && !(x.row.ask as { closedAt?: unknown }).closedAt);
        const markRow = rows.filter((u) => !!u.fakePaymentAt).sort((a, b) => new Date(a.fakePaymentAt!).getTime() - new Date(b.fakePaymentAt!).getTime())[0];
        let entry: Pick<MutedEntry, 'source' | 'at' | 'by' | 'reason' | 'reasonCodes' | 'evidence' | 'preMarkCanReply'>;
        let shown = list;
        if (markRow) {
            const ids = new Set(markRow.fakePaymentProofIds ?? []);
            const evidence = ids.size ? list.filter((x) => ids.has(x.c.proofId)) : creditedRows;
            if (evidence.length) shown = evidence;
            entry = {
                source: 'operator_mark', at: iso(markRow.fakePaymentAt), by: markRow.fakePaymentBy ?? null,
                reason: markRow.fakePaymentReason ?? null, reasonCodes: [], evidence: evidence.map(proofCard),
                preMarkCanReply: typeof markRow.fakePaymentPrev?.canReply === 'number' ? markRow.fakePaymentPrev.canReply : null,
            };
        } else if (blocks.length) {
            const latest = Math.max(...blocks.map((x) => new Date(x.row.ask!.blockedAt!).getTime()));
            shown = blocks;
            entry = {
                source: 'fraud_block', at: iso(latest), by: null, reason: null,
                reasonCodes: uniqSorted(blocks.flatMap((x) => x.row.ask?.reasons ?? [])), evidence: blocks.map(proofCard), preMarkCanReply: null,
            };
        } else {
            entry = { source: 'unknown', at: null, by: null, reason: null, reasonCodes: [], evidence: [], preMarkCanReply: null };
        }
        mutedEntries.push({
            chatId: chat,
            username: usernameOf(chat),
            name: nameOf(chat),
            clients: uniqSorted([...rows.map((u) => u.clientId), ...list.map((x) => String(x.row.clientId))]),
            personas: [...rows].sort((a, b) => (a.profile < b.profile ? -1 : 1))
                .map((u) => ({ profile: u.profile, clientId: u.clientId ?? null, canReply: typeof u.canReply === 'number' ? u.canReply : null })),
            ...entry,
            creditedAmount,
            ownFakeSign,
            likelyWrong: creditedAmount > 0 && !ownFakeSign,
            history: rows.flatMap((u) => u.fakePaymentHistory ?? []).filter((h, i, all) =>
                all.findIndex((o) => o.action === h.action && iso(o.at) === iso(h.at)) === i),
            stamp: stampOfAll(shown),
            noProofs: list.length === 0,
        });
    }
    mutedEntries.sort((a, b) => Number(b.likelyWrong) - Number(a.likelyWrong) || b.creditedAmount - a.creditedAmount
        || (new Date(b.at ?? 0).getTime() - new Date(a.at ?? 0).getTime()) || (a.chatId < b.chatId ? -1 : 1));

    const refused: RefusedEntry[] = [];
    const inCheck = new Set(check.map((e) => e.chatId));
    /** Refused but passes every genuine check: only for a chat in no other view (the rule since 2026-11-07). */
    const genuineRefusal = (chat: string, list: ReviewItem[], x: ReviewItem): boolean => {
        if (inMuted(chat) || inCheck.has(chat) || !looksGenuine(x)) return false;
        const t = msOf(x.row);
        if (list.some((y) => y.c.credited && msOf(y.row) > t && msOf(y.row) - t <= DAY_MS)) return false;
        const sha = shaOf(x.row);
        return !(sha && (shaCount.get(sha) ?? 0) > 1);
    };
    /**
     * Called fake by the bot, one entry per payment: re-sends are repeats, and a later credit of the same amount in the
     * chat within 24 h means the payment was credited after all. Listed whatever other view shows the chat. A failed or
     * unfinished payment is no missed credit.
     */
    const fakeRefusal = (list: ReviewItem[], x: ReviewItem): boolean => {
        if (!FAKE_REFUSAL_OUTCOMES.has(String(x.c.outcome)) || x.c.reasons.some((code) => NOT_A_MISSED_CREDIT_CODES.has(code))) return false;
        const t = msOf(x.row);
        return !list.some((y) => y.c.credited && y.c.amount === x.c.amount && msOf(y.row) > t && msOf(y.row) - t <= DAY_MS);
    };
    for (const [chat, list] of byChat) {
        const blocked = inMuted(chat);
        for (const x of list) {
            if (x.c.credited || x.c.repeat) continue;
            const kind: RefusedKind | null = genuineRefusal(chat, list, x) ? 'genuine' : fakeRefusal(list, x) ? 'fake' : null;
            if (!kind) continue;
            const label = REFUSED_LABELS[String(x.c.outcome)] ?? 'Not credited';
            refused.push({
                ...proofCard(x),
                username: usernameOf(chat),
                name: nameOf(chat),
                refusedReason: x.c.reasons.length ? `${label}: ${x.c.reasons.join(', ')}` : label,
                stamp: x.c.stamp,
                kind,
                blocked,
                blockedByBot: x.row.ask?.kind === 'fraud' && !!x.row.ask.blockedAt,
            });
        }
    }
    refused.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return { check, muted: mutedEntries, refused, asks };
}

/** A refusal that doubts authenticity, payee ours, printed at most FRESH_MS before arrival, fake score under the line, no real fake code, not a reuse copy. */
function looksGenuine(x: ReviewItem): boolean {
    const r = x.row;
    if (NOT_A_MISSED_CREDIT_OUTCOMES.has(String(x.c.outcome)) || x.c.reasons.some((code) => NOT_A_MISSED_CREDIT_CODES.has(code))) return false;
    if (r.verdict?.payee !== 'ours') return false;
    if (x.c.fakeScore !== null && x.c.fakeScore >= REVIEW_FAKE_SCORE) return false;
    if (x.c.reasons.some(isRealFakeReason)) return false;
    if (x.c.reusedFrom) return false;
    const printed = r.time?.state === 'known' && typeof r.time.epochMs === 'number' ? r.time.epochMs : null;
    if (printed === null) return false;
    const age = msOf(r) - printed;
    if (age > FRESH_MS || age < -SKEW_MS) return false;
    return true;
}
