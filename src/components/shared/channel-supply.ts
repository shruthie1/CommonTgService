/**
 * Channel supply (2026-11-29): keep each live sender's channel pool stocked with channels the fleet
 * has barely tried, so tg-platform's picker always has channels to explore.
 *
 * Audit 2026-11-29 (read-only): a typical promote pool held ~3 untried channels (25 of 167 picker
 * cycles had none); new channels yield ~2x incumbents (promote 0.09 vs 0.04 DMs per delivered send).
 *
 * Pure rules only (no Nest, no Mongo models), shared by the promote join sweep (BaseClientService)
 * and the tg-aut main join cycle (AppService). Join pacing and caps stay with the callers.
 */
import { maskMobile } from '../monitor/monitor-util';

const DAY_MS = 24 * 60 * 60 * 1000;

export const CHANNEL_SUPPLY = Object.freeze({
    /** Below this many low-try channels in its pool a mobile gets new channels. */
    MIN_LOW_TRY: 10,
    /** Top the pool up to this many low-try channels. */
    TARGET_LOW_TRY: 20,
    /** Low-try = fewer than this many delivered sends fleet-wide (MIRROR of tg-platform DM_LOW_TRY_DELIVERED). */
    LOW_TRY_DELIVERED: 5,
    /** Strong lifetime yield: credited DMs >= STRONG_MIN_RATE of >= STRONG_MIN_RESOLVED resolved sends. */
    STRONG_MIN_RESOLVED: 30,
    STRONG_MIN_RATE: 0.1,
    /** A strong channel not promoted by any sender for this long is idle: rejoin it first. */
    STRONG_IDLE_MS: 3 * DAY_MS,
    /** At most this many rejoins per batch, so rejoins never crowd out the untried channels. */
    REJOIN_PER_BATCH: 5,
    /** A mobile found stocked (or at a cap, the chat ceiling, or with no candidates) is not connected again for this long. */
    STOCKED_RECHECK_MS: 12 * 60 * 60 * 1000,
    /** After a transient supply failure (candidate query, queue full, error) retry no sooner than this. */
    SKIP_RETRY_MS: 3 * 60 * 60 * 1000,
    /** One selection (promote) or cycle (mains) gives each rejoin channel to at most this many senders. */
    REJOIN_SENDERS_PER_ROUND: 2,
    /** Never join past this many channels/groups (Telegram refuses at 500: CHANNELS_TOO_MUCH). */
    CHAT_CEILING: 490,
    /**
     * Promote keeps only this many sendable channels, the largest by participants (MIRROR of tg-platform
     * promote-clients MAX_CHANNELS_CACHE / selectParticipantShortlist). Stock above it is invisible.
     */
    RUNTIME_SHORTLIST: 300,
    /** Harsh SpamBot verdicts rest this long (MIRROR of tg-platform PROMOTE_HARSH_REST_MS). */
    HARSH_REST_MS: 30 * DAY_MS,
});

// MIRROR of tg-platform picker EXPLORE_EXIT_BANS: v2.hb at or above this leaves the explore lane (isExploreExited).
const EXPLORE_EXIT_BANS = 3;
// MIRROR of tg-platform tg-core experiment-arm V2_ANCHOR_MS / V2_HALF_LIFE_MS (decayed v2 counters).
const V2_ANCHOR_MS = Date.UTC(2026, 10, 1);
const V2_HALF_LIFE_MS = 7 * DAY_MS;
// Same exclusion as the join query (channel-intelligence-read.service buildChannelIntelligenceExclusionFlag).
const MAX_CONSECUTIVE_ERRORS = 3;
const DELETE_RATIO_MIN_ATTEMPTED = 10;
/** Default of channel-intelligence-read.service getJoinDeleteRatioLimit (not imported: that file imports this one). */
const DEFAULT_DELETE_RATIO_LIMIT = 0.3;

/** The channelIntelligence fields these rules read (written by tg-platform; CMS only reads). */
export interface SupplyIntelDoc {
    channelId?: unknown;
    outcomes?: { attempted?: unknown; deleted?: unknown } | null;
    DMs?: { credited?: unknown } | null;
    v2?: { n2?: unknown; dl?: unknown; hb?: unknown } | null;
    safety?: { status?: unknown; consecutiveErrors?: unknown } | null;
    timestamps?: { lastPromotionAtMs?: unknown } | null;
}

/** Projection for SupplyIntelDoc reads. */
export const SUPPLY_INTEL_PROJECTION = Object.freeze({
    channelId: 1,
    'outcomes.attempted': 1,
    'outcomes.deleted': 1,
    'DMs.credited': 1,
    'v2.n2': 1,
    'v2.dl': 1,
    'v2.hb': 1,
    'safety.status': 1,
    'safety.consecutiveErrors': 1,
    'timestamps.lastPromotionAtMs': 1,
});

function positive(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Mongo `$convert: {to: 'double', onError: 0, onNull: 0}`, as the join query's numFromCi reads these fields. */
function asDouble(value: unknown): number {
    if (typeof value === 'number') return Number.isNaN(value) ? 0 : value;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'string' && value.trim() !== '' && value.trim() === value) {
        const n = Number(value);
        return Number.isNaN(n) ? 0 : n;
    }
    return 0;
}

/** The join query's exclusion flag (buildChannelIntelligenceExclusionFlag), with the same coercion. */
function isBlockedIntel(doc: SupplyIntelDoc, deleteRatioLimit: number): boolean {
    if (doc.safety?.status === 'blocked' || asDouble(doc.safety?.consecutiveErrors) >= MAX_CONSECUTIVE_ERRORS) return true;
    const attempted = asDouble(doc.outcomes?.attempted);
    return attempted >= DELETE_RATIO_MIN_ATTEMPTED && asDouble(doc.outcomes?.deleted) / attempted > deleteRatioLimit;
}

/** MIRROR of tg-platform picker isExploreExited: promote no longer explores (sends to) this channel. */
export function isExploreExitedDoc(doc: SupplyIntelDoc | null | undefined): boolean {
    return positive(doc?.v2?.hb) >= EXPLORE_EXIT_BANS;
}

/** Decay factor of the anchored v2 counters at nowMs. */
export function v2DecayFactor(nowMs: number): number {
    return Math.pow(2, -(nowMs - V2_ANCHOR_MS) / V2_HALF_LIFE_MS);
}

/** Delivered sends fleet-wide (MIRROR of tg-platform picker dmDeliveredCount). */
export function lowTryDeliveredCount(doc: SupplyIntelDoc | null | undefined, nowMs: number): number {
    return Math.max(positive(doc?.outcomes?.attempted), positive(doc?.v2?.n2), positive(doc?.v2?.dl) * v2DecayFactor(nowMs));
}

/**
 * Untried (no doc) or low-try, and not a channel the join query excludes. `deleteRatioLimit` only matters
 * from 10 resolved sends, so it never changes a low-try verdict; it is a parameter for symmetry.
 */
export function isLowTryDoc(doc: SupplyIntelDoc | null | undefined, nowMs: number, deleteRatioLimit = DEFAULT_DELETE_RATIO_LIMIT): boolean {
    if (!doc) return true;
    if (isBlockedIntel(doc, deleteRatioLimit) || isExploreExitedDoc(doc)) return false;
    return lowTryDeliveredCount(doc, nowMs) < CHANNEL_SUPPLY.LOW_TRY_DELIVERED;
}

/** Strong lifetime yield and not promoted by anyone in STRONG_IDLE_MS. */
export function isStrongIdleDoc(doc: SupplyIntelDoc | null | undefined, nowMs: number, deleteRatioLimit = DEFAULT_DELETE_RATIO_LIMIT): boolean {
    if (!doc || isBlockedIntel(doc, deleteRatioLimit) || isExploreExitedDoc(doc)) return false;
    const attempted = positive(doc.outcomes?.attempted);
    if (attempted < CHANNEL_SUPPLY.STRONG_MIN_RESOLVED) return false;
    if (positive(doc.DMs?.credited) / attempted < CHANNEL_SUPPLY.STRONG_MIN_RATE) return false;
    return positive(doc.timestamps?.lastPromotionAtMs) < nowMs - CHANNEL_SUPPLY.STRONG_IDLE_MS;
}

export type SupplySkipReason = 'stocked' | 'daily_cap' | 'chat_ceiling';

/** How many channels to queue for a pool holding `lowTry` low-try channels. */
export function supplyNeed(input: { lowTry: number; remainingToday: number; chatCount: number }): { need: number; reason: SupplySkipReason | null } {
    if (input.lowTry >= CHANNEL_SUPPLY.MIN_LOW_TRY) return { need: 0, reason: 'stocked' };
    const remaining = Math.max(0, Math.floor(input.remainingToday));
    if (remaining === 0) return { need: 0, reason: 'daily_cap' };
    const headroom = Math.max(0, CHANNEL_SUPPLY.CHAT_CEILING - Math.max(0, input.chatCount || 0));
    if (headroom === 0) return { need: 0, reason: 'chat_ceiling' };
    return { need: Math.min(CHANNEL_SUPPLY.TARGET_LOW_TRY - input.lowTry, remaining, headroom), reason: null };
}

// ---- health gate (joins only; accounts are never paused from sending) ----

export type JoinHealthSkipReason = 'harsh' | 'limited';

export interface JoinHealthVerdict {
    spamStatus?: unknown;
    limitedUntil?: unknown;
    verdictAt?: unknown;
    spamCheckedAt?: unknown;
}

function timeMs(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const ms = value instanceof Date ? value.getTime() : new Date(value as string | number).getTime();
    return Number.isFinite(ms) ? ms : null;
}

/**
 * MIRROR of tg-platform promoteSpamSkipReason (packages/tg-db promote.repository.ts), the rule promote
 * selection applies to accountHealth: harsh within 30 days of the last verdict (verdictAt, else
 * spamCheckedAt), or a limit that has not ended. No verdict = healthy.
 */
export function joinHealthSkipReason(verdict: JoinHealthVerdict | null | undefined, nowMs: number): JoinHealthSkipReason | null {
    const checkedMs = timeMs(verdict?.verdictAt) ?? timeMs(verdict?.spamCheckedAt);
    if (verdict?.spamStatus === 'harsh' && checkedMs !== null && checkedMs > nowMs - CHANNEL_SUPPLY.HARSH_REST_MS) return 'harsh';
    const untilMs = timeMs(verdict?.limitedUntil);
    return untilMs !== null && untilMs > nowMs ? 'limited' : null;
}

/** The slice of a native collection read here (model.db.collection('accountHealth')). */
export interface JoinHealthCollection {
    find(filter: Record<string, unknown>, options?: Record<string, unknown>): { toArray(): Promise<Record<string, unknown>[]> };
}

const HEALTH_READ_MAX_TIME_MS = 3_000;

/** The accountHealth key for a mobile: trimmed, no leading '+'. Never throws (legacy mobiles included). */
export function supplyMobileKey(mobile: unknown): string {
    return String(mobile ?? '').trim().replace(/^\+/, '');
}
const canonicalMobile = supplyMobileKey;

/**
 * Mobiles that must not join now, keyed by canonical mobile (no '+'). Reads accountHealth (the verdict
 * tg-platform and CMS both write) by `_id` in both forms. Throws when it cannot read: callers skip
 * supply joins for this run (fail closed) instead of joining with unknown health.
 */
export async function readJoinHealthSkips(
    collection: JoinHealthCollection | null | undefined,
    mobiles: readonly unknown[],
    nowMs: number,
): Promise<Map<string, JoinHealthSkipReason>> {
    if (!collection || typeof collection.find !== 'function') throw new Error('no accountHealth handle');
    const canon = [...new Set(mobiles.map(canonicalMobile).filter(Boolean))];
    const skips = new Map<string, JoinHealthSkipReason>();
    if (canon.length === 0) return skips;
    const rows = await collection.find(
        { _id: { $in: canon.flatMap((m) => [m, `+${m}`]) } },
        { projection: { spamStatus: 1, limitedUntil: 1, verdictAt: 1, spamCheckedAt: 1 }, maxTimeMS: HEALTH_READ_MAX_TIME_MS },
    ).toArray();
    for (const row of rows) {
        const reason = joinHealthSkipReason(row, nowMs);
        if (reason) skips.set(canonicalMobile(row._id), reason);
    }
    return skips;
}

/** Rejoin channels already given to REJOIN_SENDERS_PER_ROUND senders this round (to exclude from the next pick). */
export function saturatedRejoinIds(use: ReadonlyMap<string, number>): string[] {
    return [...use].filter(([, n]) => n >= CHANNEL_SUPPLY.REJOIN_SENDERS_PER_ROUND).map(([id]) => id);
}

/**
 * Claim the rejoins of one pick (the first `rejoin` channels) against this round's per-channel use: a
 * rejoin channel already at REJOIN_SENDERS_PER_ROUND senders is dropped, the others are counted.
 * Synchronous, so concurrent picks (the main cycle runs clients in parallel) cannot over-claim.
 */
export function claimRejoins<T extends { channelId?: unknown }>(
    picked: { channels: T[]; rejoin: number; untried: number },
    use: Map<string, number>,
): { channels: T[]; rejoin: number; untried: number } {
    const rejoins: T[] = [];
    for (const channel of picked.channels.slice(0, picked.rejoin)) {
        const id = String(channel.channelId);
        const n = use.get(id) ?? 0;
        if (n >= CHANNEL_SUPPLY.REJOIN_SENDERS_PER_ROUND) continue;
        use.set(id, n + 1);
        rejoins.push(channel);
    }
    const untried = picked.channels.slice(picked.rejoin);
    return { channels: [...rejoins, ...untried], rejoin: rejoins.length, untried: untried.length };
}

/** `[channel-supply] kind=<kind> k=v ...`; a `mobile` field is masked. */
export function formatSupplyLine(kind: string, fields: Record<string, unknown>): string {
    const parts = Object.entries(fields).map(([key, value]) => `${key}=${key === 'mobile' ? maskMobile(value) : value}`);
    return ['[channel-supply]', `kind=${kind}`, ...parts].join(' ');
}
