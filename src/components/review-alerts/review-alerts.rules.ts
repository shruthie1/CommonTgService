import { REVIEW_FAKE_SCORE, ReviewItem, isFakeReason, istDay, normUtr } from '../payment-proofs/payment-proofs.classify';
import { ChatUser, CheckEntry, NOT_A_MISSED_CREDIT_CODES, isRealFakeReason } from '../payment-proofs/payment-proofs.views';
import type { CallStamps } from '../payment-proofs/payment-proofs.service';

/**
 * Review push alerts (docs/design/2026-12-26-review-push-alerts.md). Pure: picks the "Credit it?", "Block it?", "Paid",
 * "Check this payment" and "No call yet" alerts from the cached payment-proofs window. No reads, no clock: `now` comes in.
 */

export type AlertLane = 'credit' | 'block' | 'paid' | 'refused' | 'nocall';

const MIN_MS = 60_000;
/** Credit it: lowest amount. */
export const CREDIT_MIN_AMOUNT = 20;
/** tg-aut never credits a receipt of ₹1,000 or more (owner 2026-10-25): nothing to credit by hand. */
export const CREDIT_MAX_AMOUNT = 1000;
/** ₹300 and over waits CREDIT_WAIT_HIGH_MS, under it CREDIT_WAIT_LOW_MS (the wait drops chats that fix themselves). */
export const CREDIT_HIGH_AMOUNT = 300;
export const CREDIT_WAIT_HIGH_MS = 3 * MIN_MS;
export const CREDIT_WAIT_LOW_MS = 10 * MIN_MS;
/** Paid: every credited payment of this amount or more is told, one push each (owner 2026-12-30). */
export const PAID_MIN_AMOUNT = 200;
/** No call yet: a hand credit with no connected call this long after the credit (owner 2026-12-30). */
export const NO_CALL_WAIT_MS = 15 * MIN_MS;
/** Under this a hand credit owes no call (tg-aut payments/ladder.ts PAID_MIN). */
export const NO_CALL_MIN_AMOUNT = 30;
/** tg-aut addVideo stamps callTime this long before the show completed (tg-db user-data.repository addVideo). */
export const SHOW_STAMP_BACKDATE_MS = 5 * MIN_MS;
/** Only screenshots from the last hour alert: the first run never sends a backlog. */
export const ALERT_FRESH_MS = 60 * MIN_MS;
/** Details asked on ₹300+ is included even with no details sent (design table). */
export const DETAILS_ASK_CODES: ReadonlySet<string> = new Set(['NO_UTR_VELOCITY', 'DETAILS_PAGE_AWAITED']);
/** Check this payment: tg-aut could not read the payee (verdict outcome `other`). */
export const PAYEE_UNKNOWN = 'PAYEE_UNKNOWN';

export interface AlertCandidate {
    /** reviewAlerts _id: chatId:lane:day (IST day of the screenshot); paid and nocall alerts are per payment, proofId:lane. */
    key: string;
    lane: AlertLane;
    chatId: string;
    day: string;
    clientId: string;
    proofId: string;
    amount: number;
    reasons: string[];
    /** Short reason for the push body: no name, image or chat id. */
    why: string;
    /** The screenshot's arrival time (ms); for nocall the hand credit's time. */
    at: number;
}

export interface PushPayload {
    type: 'review-alert';
    lane: AlertLane;
    title: string;
    body: string;
    url: string;
    tag: string;
}

const msOf = (x: ReviewItem) => new Date(x.row.createdAt).getTime();
const shaOf = (x: ReviewItem): string | null => {
    const s = x.row.imageSha256 || x.row.image?.sha256;
    return typeof s === 'string' && s ? s : null;
};
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.length > 0) : []);
export const alertKey = (chatId: string, lane: AlertLane, day: string) => `${chatId}:${lane}:${day}`;

/** Every code tg-aut recorded on the screenshot (verdict reasons + the ask's reasons). */
function codesOf(x: ReviewItem): string[] {
    return [...new Set([...x.c.reasons, ...strings(x.row.ask?.reasons)])];
}

/** The screenshot itself carries a fake sign: a fake or tamper code, a fake score at the line, or image model signs. */
export function hasFakeSign(x: ReviewItem): boolean {
    if (codesOf(x).some((c) => isFakeReason(c) || isRealFakeReason(c))) return true;
    if (x.c.fakeScore !== null && x.c.fakeScore >= REVIEW_FAKE_SCORE) return true;
    return strings(x.row.verdict?.fakeSignals).length > 0;
}

/**
 * Credit it, per screenshot (design table): not credited, not reviewed, payee ours, payment finished, ₹20 to under
 * ₹1,000, no fake sign, not a reused receipt or repeat. Outcome `other`, or `old_time` (details asked) only at ₹300+
 * with NO_UTR_VELOCITY / DETAILS_PAGE_AWAITED. Fake, not ours, cross client, over limit and not a receipt never pass.
 */
export function isCreditCandidate(x: ReviewItem): boolean {
    const { c, row } = x;
    if (c.credited || c.repeat || c.reviewed || c.reusedFrom) return false;
    if (row.verdict?.payee !== 'ours') return false;
    if (c.amount === null || c.amount < CREDIT_MIN_AMOUNT || c.amount >= CREDIT_MAX_AMOUNT) return false;
    const codes = codesOf(x);
    if (codes.some((code) => NOT_A_MISSED_CREDIT_CODES.has(code))) return false;
    if (hasFakeSign(x)) return false;
    if (c.outcome === 'other') return true;
    if (c.outcome === 'old_time') return c.amount >= CREDIT_HIGH_AMOUNT && codes.some((code) => DETAILS_ASK_CODES.has(code));
    return false;
}

export const creditWaitMs = (amount: number) => (amount >= CREDIT_HIGH_AMOUNT ? CREDIT_WAIT_HIGH_MS : CREDIT_WAIT_LOW_MS);

const CODE_WORDS: Record<string, string> = {
    NO_UTR_VELOCITY: 'No UTR',
    NO_UTR: 'No UTR',
    DETAILS_PAGE_AWAITED: 'Details asked',
    NO_REAL_REFERENCE: 'No real reference',
    MODEL_DOUBT: 'Model doubt',
};
/** Reason words for the body: known codes in words, else the first code in lower case, else a fixed text. */
export function creditWhy(codes: string[]): string {
    const known = codes.map((c) => CODE_WORDS[c]).filter((w): w is string => !!w);
    if (known.length) return [...new Set(known)].slice(0, 2).join(', ');
    const code = codes.find((c) => /^[A-Z0-9_]{2,40}$/.test(c));
    return code ? code.toLowerCase().replace(/_/g, ' ') : 'Not credited';
}

/** What both "not credited" lanes look up: screenshots per chat, every credited UTR, and the chats that sent each image. */
interface ChatIndex {
    byChat: Map<string, ReviewItem[]>;
    creditedUtrs: Set<string>;
    shaChats: Map<string, Set<string>>;
}

function indexChats(items: ReviewItem[]): ChatIndex {
    const ix: ChatIndex = { byChat: new Map(), creditedUtrs: new Set(), shaChats: new Map() };
    for (const x of items) {
        const chat = String(x.row.chatId);
        ix.byChat.set(chat, [...(ix.byChat.get(chat) ?? []), x]);
        const utr = x.c.credited ? normUtr(x.row.utr) : null;
        if (utr) ix.creditedUtrs.add(utr);
        const sha = shaOf(x);
        if (sha) ix.shaChats.set(sha, (ix.shaChats.get(sha) ?? new Set()).add(chat));
    }
    return ix;
}

/** Settled or copied: its UTR was credited anywhere, its image was sent in another chat, or the chat was credited after it. */
function settledOrCopied(x: ReviewItem, chatList: ReviewItem[], ix: ChatIndex): boolean {
    const utr = normUtr(x.row.utr);
    if (utr && ix.creditedUtrs.has(utr)) return true;
    const sha = shaOf(x);
    if (sha && (ix.shaChats.get(sha)?.size ?? 0) > 1) return true;
    const at = msOf(x);
    return chatList.some((y) => y.c.credited && msOf(y) > at);
}

/** One alert per key: the highest amount, the newest on a tie. */
function keepBest(best: Map<string, AlertCandidate>, c: AlertCandidate): void {
    const prev = best.get(c.key);
    if (prev && (prev.amount > c.amount || (prev.amount === c.amount && prev.at >= c.at))) return;
    best.set(c.key, c);
}

/**
 * The "not credited" lanes (Credit it?, Check this payment): one alert per chat and IST day (the highest amount). A
 * screenshot is due its wait after it arrived and only within ALERT_FRESH_MS; settled or copied ones drop. `skipChat`
 * drops a whole chat, `whyOf` says why the screenshot alerts (null = it does not). `nextDueAt` = the earliest
 * candidate not yet due (null = none), so the job knows when to look again with no new screenshot.
 */
function pickUncredited(
    lane: 'credit' | 'refused', items: ReviewItem[], users: Map<string, ChatUser[]>, now: number,
    skipChat: (chat: string, rows: ChatUser[]) => boolean, whyOf: (x: ReviewItem) => { reasons: string[]; why: string } | null,
): { due: AlertCandidate[]; nextDueAt: number | null } {
    const ix = indexChats(items);
    const best = new Map<string, AlertCandidate>();
    let nextDueAt: number | null = null;
    for (const [chat, list] of ix.byChat) {
        if (skipChat(chat, users.get(chat) ?? [])) continue;
        for (const x of list) {
            const at = msOf(x);
            if (!Number.isFinite(at) || now - at > ALERT_FRESH_MS) continue;
            const why = whyOf(x);
            if (!why || settledOrCopied(x, list, ix)) continue;
            const dueAt = at + creditWaitMs(x.c.amount!);
            if (dueAt > now) {
                nextDueAt = nextDueAt === null ? dueAt : Math.min(nextDueAt, dueAt);
                continue;
            }
            const day = istDay(at);
            keepBest(best, {
                key: alertKey(chat, lane, day), lane, chatId: chat, day, clientId: String(x.row.clientId), proofId: x.c.proofId,
                amount: x.c.amount!, ...why, at,
            });
        }
    }
    return { due: [...best.values()], nextDueAt };
}

/**
 * Credit it alerts due at `now` (see pickUncredited). Dropped when the chat is marked fake or muted (canReply 0), when
 * the chat (any persona) was credited after it, or when its UTR was credited anywhere.
 */
export function pickCreditAlerts(
    items: ReviewItem[], users: Map<string, ChatUser[]>, now: number, marked: ReadonlySet<string> = new Set(),
): { due: AlertCandidate[]; nextDueAt: number | null } {
    return pickUncredited(
        'credit', items, users, now,
        (chat, rows) => marked.has(chat) || rows.some((u) => !!u.fakePaymentAt || u.canReply === 0),
        (x) => {
            if (!isCreditCandidate(x)) return null;
            const codes = codesOf(x);
            return { reasons: codes, why: creditWhy(codes) };
        },
    );
}

export type RefusedWhy = 'blocked' | 'payee_unknown';
const REFUSED_WORDS: Record<RefusedWhy, string> = { blocked: 'Blocked by bot', payee_unknown: 'Payee unreadable' };
/** Refused for a reason that is no doubt about the receipt: never a Check this payment push. */
const REFUSED_NEVER_OUTCOMES: ReadonlySet<string> = new Set(['credited', 'repeat', 'cross_client', 'not_ours', 'not_receipt', 'over_limit']);
/** A failed or pending payment is no money (on top of NOT_A_MISSED_CREDIT_CODES). */
const NOT_PAID_CODES: ReadonlySet<string> = new Set(['STATUS_FAILED', 'STATUS_PENDING']);
/** Hard proof the receipt is fake or not ours: a second fake, the wrong payee name, made-up text, an edited picture, a reused UTR. */
const PROVEN_FAKE_CODES: ReadonlySet<string> = new Set([
    'SECOND_FAKE', 'LAXMI_PAYEE', 'PERSONA_PAYEE', 'UPI_NOT_OURS', 'FAKE_TEXT', 'EDITED_PICTURE', 'AI_WATERMARK',
]);
const PROVEN_FAKE_PREFIXES = ['DISCLAIMER_', 'BLOCKLIST_', 'UTR_REUSED'];
export const isProvenFake = (code: string) => PROVEN_FAKE_CODES.has(code) || PROVEN_FAKE_PREFIXES.some((p) => code.startsWith(p));

/**
 * Why a refused screenshot may still be genuine, or null: the payment check blocked the chat over it (ask.blockedAt)
 * on a soft sign, or tg-aut could not read the payee (outcome `other` + PAYEE_UNKNOWN). ₹20 to under ₹1,000, not
 * credited, not a repeat or reused receipt, not reviewed, no failed payment and no hard proof of a fake.
 */
export function refusedWhy(x: ReviewItem): RefusedWhy | null {
    const { c, row } = x;
    if (c.credited || c.repeat || c.reviewed || c.reusedFrom || REFUSED_NEVER_OUTCOMES.has(String(c.outcome))) return null;
    if (c.amount === null || c.amount < CREDIT_MIN_AMOUNT || c.amount >= CREDIT_MAX_AMOUNT) return null;
    const codes = codesOf(x);
    if (codes.some((code) => NOT_A_MISSED_CREDIT_CODES.has(code) || NOT_PAID_CODES.has(code) || isProvenFake(code))) return null;
    if (row.ask?.kind === 'fraud' && !!row.ask.blockedAt) return 'blocked';
    if (c.outcome === 'other' && codes.includes(PAYEE_UNKNOWN)) return 'payee_unknown';
    return null;
}

/** Marked fake by a person (the payment check's own marks carry `system:`, like SYSTEM_MARK_BY). */
const operatorMarked = (rows: ChatUser[]) => rows.some((u) => !!u.fakePaymentAt && !String(u.fakePaymentBy ?? '').startsWith('system:'));

/**
 * Check this payment alerts due at `now` (see pickUncredited): a refused screenshot that may be genuine (refusedWhy).
 * A chat blocked by the payment check still alerts; a chat an operator marked fake does not.
 */
export function pickRefusedAlerts(items: ReviewItem[], users: Map<string, ChatUser[]>, now: number): { due: AlertCandidate[]; nextDueAt: number | null } {
    return pickUncredited('refused', items, users, now, (_chat, rows) => operatorMarked(rows), (x) => {
        const why = refusedWhy(x);
        return why ? { reasons: [why], why: REFUSED_WORDS[why] } : null;
    });
}

/** A sign label without anything a person wrote or a model read (image model signs can quote the receipt). */
export function blockWhy(labels: string[]): string {
    const label = labels[0];
    if (!label) return 'Fake sign';
    if (label.startsWith('Image model')) return 'Image model doubt';
    const codes = label.match(/^Fake sign: ([A-Z0-9_, ]+)$/);
    if (codes) return codes[1].split(',').map((s) => s.trim()).filter(Boolean).slice(0, 2).join(', ');
    return label.replace(/[^A-Za-z0-9₹ ,.()_-]/g, '').slice(0, 60) || 'Fake sign';
}

/**
 * Block it alerts: check view entries in group `fake` with no stamp (not muted or marked), whose newest unreviewed
 * credited screenshot arrived within ALERT_FRESH_MS. No wait. Amount = the unreviewed credited ₹.
 */
export function pickBlockAlerts(check: CheckEntry[], items: ReviewItem[], now: number): AlertCandidate[] {
    const byProof = new Map(items.map((x) => [x.c.proofId, x]));
    const out: AlertCandidate[] = [];
    for (const e of check) {
        if (e.group !== 'fake' || e.stamp !== null || e.muted || e.marked) continue;
        const pending = e.pendingProofIds.map((id) => byProof.get(id)).filter((x): x is ReviewItem => !!x);
        if (!pending.length) continue;
        const newest = pending.reduce((a, b) => (msOf(b) > msOf(a) ? b : a));
        const at = msOf(newest);
        if (!Number.isFinite(at) || now - at > ALERT_FRESH_MS) continue;
        const pendingIds = new Set(e.pendingProofIds);
        const labels = e.reasons.filter((r) => r.kind === 'fake' && pendingIds.has(r.proofId)).map((r) => r.label);
        const all = labels.length ? labels : e.reasons.filter((r) => r.kind === 'fake').map((r) => r.label);
        const day = istDay(at);
        out.push({
            key: alertKey(e.chatId, 'block', day), lane: 'block', chatId: e.chatId, day, clientId: String(newest.row.clientId),
            proofId: newest.c.proofId, amount: e.unreviewedCredited, reasons: [...new Set(all)], why: blockWhy(all), at,
        });
    }
    return out;
}

/** Paid alerts: every credited, not uncredited screenshot of ₹200 or more within ALERT_FRESH_MS. No wait, one per payment. */
export function pickPaidAlerts(items: ReviewItem[], now: number): AlertCandidate[] {
    const out: AlertCandidate[] = [];
    for (const x of items) {
        const at = msOf(x);
        if (!x.c.credited || x.c.amount === null || x.c.amount < PAID_MIN_AMOUNT) continue;
        if (!Number.isFinite(at) || now - at > ALERT_FRESH_MS) continue;
        out.push({
            key: `${x.c.proofId}:paid`, lane: 'paid', chatId: String(x.row.chatId), day: istDay(at), clientId: String(x.row.clientId),
            proofId: x.c.proofId, amount: x.c.amount, reasons: [], why: '', at,
        });
    }
    return out;
}

/** When the screenshot was credited by hand (handCredit 'done'), else null. */
export function handCreditAt(x: ReviewItem): number | null {
    const h = x.row.handCredit;
    const at = h?.state === 'done' && h.at ? new Date(h.at).getTime() : NaN;
    return Number.isFinite(at) ? at : null;
}

/** A call connected on the row at or after `since`: an in-house call wrote callProgress, or a show completed (callTime). */
export function connectedSince(stamps: CallStamps | undefined, since: number): boolean {
    if (!stamps) return false;
    if (Number(stamps.callTime) + SHOW_STAMP_BACKDATE_MS >= since) return true;
    return Object.values(stamps.callProgress ?? {}).some((p) => Number(p?.updatedAt) >= since);
}

/** The persona row a hand credit owes its call from (callStamps key). */
export const callKeyOf = (x: ReviewItem) => `${x.row.chatId}:${x.row.profile}`;

/**
 * Hand credits that owe a call, before looking at calls: credited by hand within ALERT_FRESH_MS (by the credit time, not
 * the screenshot's), ₹30 or more, a Telegram chat (web chats have no Telegram call), not uncredited or stamped fake, and
 * the chat not marked fake or muted (canReply 0 on any persona). The job reads callStamps only for these.
 */
export function owedCallCredits(items: ReviewItem[], users: Map<string, ChatUser[]>, now: number, marked: ReadonlySet<string> = new Set()): ReviewItem[] {
    return items.filter((x) => {
        const at = handCreditAt(x);
        if (at === null || now - at > ALERT_FRESH_MS) return false;
        if (x.c.amount === null || x.c.amount < NO_CALL_MIN_AMOUNT) return false;
        const chat = String(x.row.chatId);
        if (chat.startsWith('web_') || marked.has(chat)) return false;
        if (x.row.uncredited || x.row.review?.decision === 'fake') return false;
        return !(users.get(chat) ?? []).some((u) => !!u.fakePaymentAt || u.canReply === 0);
    });
}

/**
 * No call yet alerts due at `now`: an owed hand credit (owedCallCredits) with no call connected on its persona row since
 * the credit, NO_CALL_WAIT_MS after the credit. One per payment. `nextDueAt` = the earliest one still waiting.
 */
export function pickNoCallAlerts(owed: ReviewItem[], calls: Map<string, CallStamps>, now: number): { due: AlertCandidate[]; nextDueAt: number | null } {
    const due: AlertCandidate[] = [];
    let nextDueAt: number | null = null;
    for (const x of owed) {
        const at = handCreditAt(x)!;
        if (connectedSince(calls.get(callKeyOf(x)), at)) continue;
        const dueAt = at + NO_CALL_WAIT_MS;
        if (dueAt > now) {
            nextDueAt = nextDueAt === null ? dueAt : Math.min(nextDueAt, dueAt);
            continue;
        }
        due.push({
            key: `${x.c.proofId}:nocall`, lane: 'nocall', chatId: String(x.row.chatId), day: istDay(at), clientId: String(x.row.clientId),
            proofId: x.c.proofId, amount: x.c.amount!, reasons: [], why: '', at,
        });
    }
    return { due, nextDueAt };
}

/** Rank: ₹ amount, then the newest screenshot (the user is active). */
export function rankAlerts(xs: AlertCandidate[]): AlertCandidate[] {
    return [...xs].sort((a, b) => b.amount - a.amount || b.at - a.at || (a.key < b.key ? -1 : 1));
}

export function alertPayload(c: AlertCandidate): PushPayload {
    const chat = encodeURIComponent(c.chatId);
    if (c.lane === 'paid') {
        return {
            type: 'review-alert', lane: 'paid', title: `Paid ₹${c.amount}`, body: `₹${c.amount} credited · ${c.clientId}`,
            url: `/review?tab=all&result=credited&chat=${chat}`, tag: `review:paid:${c.proofId}`,
        };
    }
    if (c.lane === 'nocall') {
        return {
            type: 'review-alert', lane: 'nocall', title: `No call yet ₹${c.amount}`, body: `₹${c.amount} credited by hand · ${c.clientId} · no call in 15 min`,
            url: `/review?tab=all&result=credited&chat=${chat}`, tag: `review:nocall:${c.proofId}`,
        };
    }
    if (c.lane === 'refused') {
        return {
            type: 'review-alert', lane: 'refused', title: `Check this payment ₹${c.amount}`, body: `₹${c.amount} refused · ${c.clientId} · ${c.why}`,
            url: `/review?tab=all&result=not_credited&chat=${chat}`, tag: `review:refused:${c.chatId}`,
        };
    }
    if (c.lane === 'block') {
        return {
            type: 'review-alert', lane: 'block', title: `Block it? ₹${c.amount}`,
            body: `₹${c.amount} credited · ${c.clientId} · ${c.why}`, url: `/review/check/${chat}`, tag: `review:block:${c.chatId}`,
        };
    }
    return {
        type: 'review-alert', lane: 'credit', title: `Credit it? ₹${c.amount}`,
        body: `₹${c.amount} not credited · ${c.clientId} · ${c.why}`,
        url: `/review?tab=all&result=not_credited&chat=${chat}`, tag: `review:credit:${c.chatId}`,
    };
}

/** "N to review": more than MAX_SINGLE_PER_WINDOW alerts in the window become one push. */
export function summaryPayload(xs: AlertCandidate[]): PushPayload {
    const lane: AlertLane = xs.some((x) => x.lane === 'block') ? 'block' : xs.some((x) => x.lane === 'credit') ? 'credit' : 'refused';
    const total = xs.reduce((s, x) => s + x.amount, 0);
    return {
        type: 'review-alert', lane, title: `${xs.length} to review`, body: `₹${total} in ${xs.length} screenshots`,
        url: lane === 'block' ? '/review' : '/review?tab=all&result=not_credited', tag: 'review:summary',
    };
}

/** Single alerts per SUMMARY_WINDOW_MS before the rest go out as one summary. */
export const MAX_SINGLE_PER_WINDOW = 3;
export const SUMMARY_WINDOW_MS = 10 * MIN_MS;

/**
 * Split claimed alerts (ranked) into single pushes and one summary: at most MAX_SINGLE_PER_WINDOW single pushes in
 * SUMMARY_WINDOW_MS counting `recentSingles` already sent; the rest become one summary (a rest of one goes single).
 */
export function splitForSummary(ranked: AlertCandidate[], recentSingles: number): { singles: AlertCandidate[]; summary: AlertCandidate[] } {
    const room = Math.max(0, MAX_SINGLE_PER_WINDOW - recentSingles);
    if (ranked.length <= room) return { singles: ranked, summary: [] };
    const singles = ranked.slice(0, room);
    const rest = ranked.slice(room);
    return rest.length === 1 ? { singles: [...singles, ...rest], summary: [] } : { singles, summary: rest };
}
