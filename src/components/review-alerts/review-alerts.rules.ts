import { REVIEW_FAKE_SCORE, ReviewItem, isFakeReason, istDay, normUtr } from '../payment-proofs/payment-proofs.classify';
import { ChatUser, CheckEntry, NOT_A_MISSED_CREDIT_CODES, isRealFakeReason } from '../payment-proofs/payment-proofs.views';

/**
 * Review push alerts (docs/design/2026-12-26-review-push-alerts.md). Pure: picks the "Credit it?" and "Block it?"
 * alerts from the cached payment-proofs window. No reads, no clock: `now` comes in.
 */

export type AlertLane = 'credit' | 'block';

const MIN_MS = 60_000;
/** Credit it: lowest amount. */
export const CREDIT_MIN_AMOUNT = 20;
/** tg-aut never credits a receipt of ₹1,000 or more (owner 2026-10-25): nothing to credit by hand. */
export const CREDIT_MAX_AMOUNT = 1000;
/** ₹300 and over waits CREDIT_WAIT_HIGH_MS, under it CREDIT_WAIT_LOW_MS (the wait drops chats that fix themselves). */
export const CREDIT_HIGH_AMOUNT = 300;
export const CREDIT_WAIT_HIGH_MS = 3 * MIN_MS;
export const CREDIT_WAIT_LOW_MS = 10 * MIN_MS;
/** Only screenshots from the last hour alert: the first run never sends a backlog. */
export const ALERT_FRESH_MS = 60 * MIN_MS;
/** Details asked on ₹300+ is included even with no details sent (design table). */
export const DETAILS_ASK_CODES: ReadonlySet<string> = new Set(['NO_UTR_VELOCITY', 'DETAILS_PAGE_AWAITED']);

export interface AlertCandidate {
    /** reviewAlerts _id: chatId:lane:day (IST day of the screenshot). */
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
    /** The screenshot's arrival time (ms). */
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

/**
 * Credit it alerts due at `now`: one per chat and IST day (the highest amount). A screenshot is due its wait after it
 * arrived and only within ALERT_FRESH_MS. Dropped when the chat is marked fake or muted (canReply 0), when the chat
 * (any persona) was credited after it, or when its UTR was credited anywhere. `nextDueAt` = the earliest candidate
 * not yet due (null = none), so the job knows when to look again with no new screenshot.
 */
export function pickCreditAlerts(
    items: ReviewItem[], users: Map<string, ChatUser[]>, now: number, marked: ReadonlySet<string> = new Set(),
): { due: AlertCandidate[]; nextDueAt: number | null } {
    const byChat = new Map<string, ReviewItem[]>();
    const creditedUtrs = new Set<string>();
    const shaChats = new Map<string, Set<string>>();
    for (const x of items) {
        const chat = String(x.row.chatId);
        byChat.set(chat, [...(byChat.get(chat) ?? []), x]);
        const utr = x.c.credited ? normUtr(x.row.utr) : null;
        if (utr) creditedUtrs.add(utr);
        const sha = shaOf(x);
        if (sha) shaChats.set(sha, (shaChats.get(sha) ?? new Set()).add(chat));
    }
    const best = new Map<string, AlertCandidate>();
    let nextDueAt: number | null = null;
    for (const [chat, list] of byChat) {
        const rows = users.get(chat) ?? [];
        if (marked.has(chat) || rows.some((u) => !!u.fakePaymentAt || u.canReply === 0)) continue;
        for (const x of list) {
            const at = msOf(x);
            if (!Number.isFinite(at) || now - at > ALERT_FRESH_MS || !isCreditCandidate(x)) continue;
            const utr = normUtr(x.row.utr);
            if (utr && creditedUtrs.has(utr)) continue;
            const sha = shaOf(x);
            if (sha && (shaChats.get(sha)?.size ?? 0) > 1) continue;
            if (list.some((y) => y.c.credited && msOf(y) > at)) continue;
            const dueAt = at + creditWaitMs(x.c.amount!);
            if (dueAt > now) {
                nextDueAt = nextDueAt === null ? dueAt : Math.min(nextDueAt, dueAt);
                continue;
            }
            const day = istDay(at);
            const key = alertKey(chat, 'credit', day);
            const prev = best.get(key);
            if (prev && (prev.amount > x.c.amount! || (prev.amount === x.c.amount && prev.at >= at))) continue;
            const codes = codesOf(x);
            best.set(key, {
                key, lane: 'credit', chatId: chat, day, clientId: String(x.row.clientId), proofId: x.c.proofId,
                amount: x.c.amount!, reasons: codes, why: creditWhy(codes), at,
            });
        }
    }
    return { due: [...best.values()], nextDueAt };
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

/** Rank: ₹ amount, then the newest screenshot (the user is active). */
export function rankAlerts(xs: AlertCandidate[]): AlertCandidate[] {
    return [...xs].sort((a, b) => b.amount - a.amount || b.at - a.at || (a.key < b.key ? -1 : 1));
}

export function alertPayload(c: AlertCandidate): PushPayload {
    const chat = encodeURIComponent(c.chatId);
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
    const lane: AlertLane = xs.some((x) => x.lane === 'block') ? 'block' : 'credit';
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
