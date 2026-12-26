/**
 * How likely a credited chat is fake (owner 2026-12-26): each sign has a chance, the chances combine, and the line to
 * list the chat gets lower as more money is at stake. Pure, no storage: recomputed from the window on every load.
 *
 * Start chances come from the 7-day measurement of 2026-12-26 (660 credited chats, 34 marked fake). 26 of those marks
 * were made by the payment check from these same signs, so they prove nothing about the signs: only answers a PERSON
 * gave (mark fake / Looks fine / unblock) move a chance. Talking to several clients or personas is never a sign.
 */
export type FakeSignKey =
    | 'own_hard' | 'own_code' | 'model' | 'id_credited_elsewhere' | 'id_seen_elsewhere' | 'image_elsewhere'
    | 'amount_changed' | 'amount_misread' | 'edited_copies' | 'sibling_hard' | 'sibling_soft';

export const START_CHANCE: Record<FakeSignKey, number> = {
    own_hard: 0.85,
    own_code: 0.6,
    model: 0.5,
    id_credited_elsewhere: 0.8,
    /** The other chat was never credited for the ID: the money came once. */
    id_seen_elsewhere: 0.1,
    image_elsewhere: 0.6,
    amount_changed: 0.7,
    /** The earlier receipt with another amount was not credited: mostly a misread amount. */
    amount_misread: 0.25,
    /** Two or more changed amounts on the chat's own credited receipt. One is mostly a misread (owner 2026-11-04). */
    edited_copies: 0.55,
    sibling_hard: 0.7,
    sibling_soft: 0.25,
};
/** Signs an own transaction ID weakens. An edited or made-up sibling is not one: a unique ID is no proof the money came. */
const ID_WEAKENS: ReadonlySet<FakeSignKey> = new Set(['sibling_soft']);

/** A start chance counts like this many answers, so one answer moves it a little and twenty decide it. */
export const START_WEIGHT = 8;
/** Every credited receipt has its own transaction ID: a doubtful other screenshot of the chat says half as much. */
export const OWN_ID_FACTOR = 0.5;

export interface FakeSign { key: FakeSignKey; label: string; /** Replaces the start chance (fake score / 100). */ chance?: number }
export interface HumanAnswer { fake: boolean; keys: ReadonlySet<FakeSignKey> }
export type AnswerCounts = Map<FakeSignKey, { fake: number; fine: number }>;

export function countAnswers(answers: Iterable<HumanAnswer>): AnswerCounts {
    const out: AnswerCounts = new Map();
    for (const a of answers) {
        for (const k of a.keys) {
            const c = out.get(k) ?? { fake: 0, fine: 0 };
            c[a.fake ? 'fake' : 'fine'] += 1;
            out.set(k, c);
        }
    }
    return out;
}

/** 0..1. One chance per kind of sign (the highest), combined as independent signs. */
export function fakeChance(signs: FakeSign[], counts: AnswerCounts, ownIds: boolean): number {
    const best = new Map<FakeSignKey, number>();
    for (const s of signs) {
        const c = counts.get(s.key) ?? { fake: 0, fine: 0 };
        const learned = ((s.chance ?? START_CHANCE[s.key]) * START_WEIGHT + c.fake) / (START_WEIGHT + c.fake + c.fine);
        const p = ownIds && ID_WEAKENS.has(s.key) ? learned * OWN_ID_FACTOR : learned;
        best.set(s.key, Math.max(best.get(s.key) ?? 0, p));
    }
    let genuine = 1;
    for (const p of best.values()) genuine *= 1 - p;
    return Math.round((1 - genuine) * 100) / 100;
}

/** Listed as likely fake from this chance: 0.5 up to ₹100 at stake, falling evenly to 0.3 from ₹500. */
export function fakeCutoff(amount: number): number {
    const share = Math.min(1, Math.max(0, (amount - 100) / 400));
    return Math.round((0.5 - 0.2 * share) * 100) / 100;
}
