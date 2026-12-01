/**
 * CMS lease on a pool session (2026-11-30). Health check, heal and rotation connect the POOL auth key from CMS.
 * tg-platform treats AUTH_KEY_DUPLICATED as permanent, so a second connection on that key can retire the account.
 * Around every such connect CMS takes a short `accountLeases` lease, so tg-platform sees the key as held.
 *
 * Same doc and CAS as tg-platform (MIRROR: tg-platform packages/tg-db/src/collections/account-leases.repository.ts
 * `tryAcquire` / `renew` / `release`, packages/tg-core/src/account-lease/types.ts):
 *   _id    canonical mobile (no '+')
 *   holder { kind: 'cms', owner: 'cms:<host>:<pid>:<uuid>', app: 'cms' }
 *   until  $$NOW + ttl (Mongo clock), fence +1 on take, acquiredAt / renewedAt $$NOW, preemptRequested null,
 *   gcAt   max(until + 1 d, floodUntil + 7 d, peerFloodAt + 7 d)
 * CMS takes the lease only when it is free or expired (never its own or anyone else's unexpired lease). Held, a
 * store error or a timeout: no lease, the caller skips the connect (fail closed). Release in `finally`: holder null,
 * until $$NOW, fenced on owner + fence (a lease someone took over after expiry is never cleared).
 */
import { hostname } from 'os';
import { randomUUID } from 'crypto';
import { parkedMobileForms, PARKED_GUARD_DEADLINE_MS, PARKED_GUARD_OP_MAX_TIME_MS } from '../clients/parked-session-guard';
import { BUFFER_PROFILE, ONBOARDING_PACING, PROMOTE_PROFILE } from './onboarding/pool-profile';

export const CMS_LEASE_TTL_MS = 2 * 60 * 1000;
export const CMS_LEASE_RENEW_MS = 60 * 1000;
/**
 * M2 (review 2026-11-30): no CMS lease is renewed past this. Then it counts as lost (the caller disconnects) and expires by TTL.
 * 2026-12-01: sized to outlast the longest join round (one connect, up to joinsPerMobilePerRound joins with a
 * betweenJoins gap each) plus a 60 s margin: 4 x 180 s + 60 s = 13 min today. The 5 min literal cut rounds mid-way.
 */
export const CMS_LEASE_MAX_LIFETIME_MS =
    Math.max(BUFFER_PROFILE.joinsPerMobilePerRound, PROMOTE_PROFILE.joinsPerMobilePerRound) * ONBOARDING_PACING.joinSweep.betweenJoins.max
    + 60 * 1000;
/**
 * A `live` holder (tg-aut / promote TelegramManager) renewed within this window is busy even when its `until` passed
 * (hotfix 2026-11-30): a stalled renewal does not mean the process dropped the key. CMS never takes it over.
 */
export const LIVE_RECENT_RENEW_MS = 30 * 60 * 1000;

/** Aggregation expression: true when the lease doc has a `live` holder renewed within LIVE_RECENT_RENEW_MS ($$NOW). */
export const LIVE_HOLDER_RECENT_EXPR = {
    $and: [
        { $eq: ['$holder.kind', 'live'] },
        { $gt: [{ $ifNull: ['$renewedAt', new Date(0)] }, { $subtract: ['$$NOW', LIVE_RECENT_RENEW_MS] }] },
    ],
};
const DAY_MS = 24 * 60 * 60 * 1000;
const FLOOD_KEEP_MS = 7 * DAY_MS;
const EPOCH = new Date(0);

export interface CmsLeaseHolder {
    kind: 'cms';
    owner: string;
    app: 'cms';
}

/** One owner per CMS process (tg-platform: host:pid:uuid). */
export const CMS_LEASE_HOLDER: CmsLeaseHolder = Object.freeze({
    kind: 'cms',
    owner: `cms:${hostname()}:${process.pid}:${randomUUID()}`,
    app: 'cms',
}) as CmsLeaseHolder;

/** tg-db GC_STAGE, verbatim. */
const GC_STAGE = {
    $set: {
        gcAt: {
            $max: [
                { $add: [{ $ifNull: ['$until', EPOCH] }, DAY_MS] },
                { $add: [{ $ifNull: ['$floodUntil', EPOCH] }, FLOOD_KEEP_MS] },
                { $add: [{ $ifNull: ['$peerFloodAt', EPOCH] }, FLOOD_KEEP_MS] },
            ],
        },
    },
};

export interface LeaseCollection {
    updateOne(filter: object, update: object, options?: object): Promise<{ matchedCount?: number } | unknown>;
    findOneAndUpdate(filter: object, update: object, options?: object): Promise<unknown>;
    findOne(filter: object, options?: object): Promise<unknown>;
}

export interface LeaseDb {
    collection(name: string): unknown;
}

export interface CmsPoolLease {
    mobile: string;
    fence: number;
    /** Stop renewing and give the lease back. Never throws; safe to call twice. */
    release(): Promise<void>;
    /**
     * Stop renewing WITHOUT giving the lease back: the TTL ends it. For a caller whose disconnect did not finish (destroy
     * timed out): the key may still be connected, so no other holder may take it at once (L3).
     */
    abandon(): void;
    /** True once a renewal could not keep the lease (another holder may take the key): the caller must disconnect. */
    readonly lost: boolean;
    /** Run `fn` once when the lease is lost (at once if it already is). The caller disconnects its pool client there. */
    onLost(fn: () => unknown): void;
}

/** ok: `lease` is set. Not ok: `reason` (+ `detail`) says why; the caller must not connect. */
export interface CmsLeaseAcquire {
    ok: boolean;
    lease?: CmsPoolLease;
    reason?: 'held' | 'store_error' | 'not_a_phone';
    detail?: string;
}

interface Logger {
    warn(message: string): void;
}

function withDeadline<T>(promise: Promise<T>, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${PARKED_GUARD_DEADLINE_MS} ms`)), PARKED_GUARD_DEADLINE_MS);
        (timer as { unref?: () => void }).unref?.();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isDuplicateKeyError(error: unknown): boolean {
    const e = error as { code?: number; message?: string } | null;
    return e?.code === 11000 || /E11000|duplicate key/i.test(String(e?.message ?? ''));
}

function masked(mobile: string): string {
    return `****${mobile.slice(-4)}`;
}

/**
 * Take the CMS lease on `mobile` for `ttlMs` (renewed every `renewMs` until release). Held / error: { ok: false }.
 */
export async function acquireCmsPoolLease(
    db: LeaseDb | null | undefined,
    mobile: string,
    opts: { ttlMs?: number; renewMs?: number; maxLifetimeMs?: number; logger?: Logger; holder?: CmsLeaseHolder } = {},
): Promise<CmsLeaseAcquire> {
    const id = parkedMobileForms(mobile)[0];
    if (!id) return { ok: false, reason: 'not_a_phone' };
    const ttlMs = opts.ttlMs ?? CMS_LEASE_TTL_MS;
    const renewMs = opts.renewMs ?? CMS_LEASE_RENEW_MS;
    const maxLifetimeMs = opts.maxLifetimeMs ?? CMS_LEASE_MAX_LIFETIME_MS;
    const holder = opts.holder ?? CMS_LEASE_HOLDER;
    let coll: LeaseCollection;
    try {
        if (!db || typeof db.collection !== 'function') throw new Error('no db handle');
        coll = db.collection('accountLeases') as LeaseCollection;
    } catch (error) {
        return { ok: false, reason: 'store_error', detail: error instanceof Error ? error.message : String(error) };
    }
    const T = { maxTimeMS: PARKED_GUARD_OP_MAX_TIME_MS };
    let fence: number;
    try {
        try {
            await withDeadline(coll.updateOne(
                { _id: id },
                { $setOnInsert: { holder: null, until: null, fence: 0, preemptRequested: null, gcAt: new Date(Date.now() + DAY_MS) } },
                { upsert: true, ...T },
            ), 'lease insert');
        } catch (error) {
            if (!isDuplicateKeyError(error)) throw error;
        }
        const before = await withDeadline(coll.findOneAndUpdate(
            // Free or expired only. Not "already ours": two CMS flows on one mobile must not share the key either.
            // An expired `live` holder renewed in the last 30 min is still busy (never taken over).
            { _id: id, $or: [{ holder: null }, { $expr: { $and: [{ $lte: ['$until', '$$NOW'] }, { $not: [LIVE_HOLDER_RECENT_EXPR] }] } }] },
            [
                {
                    $set: {
                        fence: { $add: [{ $ifNull: ['$fence', 0] }, 1] },
                        acquiredAt: '$$NOW',
                        holder: { $literal: { kind: holder.kind, owner: holder.owner, app: holder.app } },
                        until: { $add: ['$$NOW', ttlMs] },
                        renewedAt: '$$NOW',
                        preemptRequested: null,
                    },
                },
                GC_STAGE,
            ],
            { returnDocument: 'before', ...T },
        ), 'lease acquire');
        // Driver 4/5 return the doc; driver 6 with includeResultMetadata returns { value }.
        const prev = (before && typeof before === 'object' && 'value' in (before as object) && !('_id' in (before as object))
            ? (before as { value: unknown }).value
            : before) as { fence?: number } | null;
        if (!prev) {
            let detail = 'held';
            try {
                const cur = await withDeadline(coll.findOne({ _id: id }, { projection: { 'holder.kind': 1, 'holder.app': 1 }, ...T }), 'lease read') as
                    { holder?: { kind?: string; app?: string } | null } | null;
                detail = `holder=${cur?.holder?.kind ?? 'unknown'}${cur?.holder?.app ? `/${cur.holder.app}` : ''}`;
            } catch { /* detail only */ }
            return { ok: false, reason: 'held', detail };
        }
        fence = (prev.fence ?? 0) + 1;
    } catch (error) {
        return { ok: false, reason: 'store_error', detail: error instanceof Error ? error.message : String(error) };
    }

    let released = false;
    let lost = false;
    let lastRenewedAt = Date.now();
    const acquiredLocalAt = lastRenewedAt;
    const lostHandlers: Array<() => unknown> = [];
    // Codex review 2026-11-30: a lease we can no longer prove we hold must stop the caller's connection before another
    // holder can take the key. Lost = a renewal matched nothing, or no renewal succeeded within ttl - renewMs.
    const markLost = (why: string) => {
        if (lost || released) return;
        lost = true;
        opts.logger?.warn(`cms-lease kind=lost mobile=${masked(id)} why=${why}: disconnecting`);
        for (const fn of lostHandlers.splice(0)) {
            try { Promise.resolve(fn()).catch(() => undefined); } catch { /* best effort */ }
        }
    };
    const renewTimer = setInterval(() => {
        if (released || lost) return;
        if (Date.now() - acquiredLocalAt >= maxLifetimeMs) {
            // M2: never renewed past the cap. Lost: the caller disconnects; the TTL ends the lease.
            markLost('max_lifetime');
            clearInterval(renewTimer);
            return;
        }
        withDeadline(coll.updateOne(
            { _id: id, 'holder.owner': holder.owner, fence, $expr: { $gt: ['$until', '$$NOW'] } },
            [{ $set: { until: { $add: ['$$NOW', ttlMs] }, renewedAt: '$$NOW' } }, GC_STAGE],
            T,
        ), 'lease renew').then((r) => {
            if ((r as { matchedCount?: number })?.matchedCount === 0) markLost('renew_matched_nothing');
            else lastRenewedAt = Date.now();
        }).catch((error) => {
            opts.logger?.warn(`cms-lease kind=renew_error mobile=${masked(id)} error=${error instanceof Error ? error.message : String(error)}`);
            if (Date.now() - lastRenewedAt >= ttlMs - renewMs) markLost('renew_error');
        });
    }, renewMs);
    (renewTimer as { unref?: () => void }).unref?.();

    return {
        ok: true,
        lease: {
            mobile: id,
            fence,
            get lost() { return lost; },
            onLost: (fn: () => unknown) => {
                if (lost) { try { Promise.resolve(fn()).catch(() => undefined); } catch { /* best effort */ } return; }
                lostHandlers.push(fn);
            },
            abandon: () => {
                if (released) return;
                released = true;
                clearInterval(renewTimer);
                opts.logger?.warn(`cms-lease kind=abandoned mobile=${masked(id)}: not released, expires by TTL`);
            },
            release: async () => {
                if (released) return;
                released = true;
                clearInterval(renewTimer);
                try {
                    await withDeadline(coll.updateOne(
                        { _id: id, 'holder.owner': holder.owner, fence },
                        [{ $set: { holder: null, until: '$$NOW', preemptRequested: null } }, GC_STAGE],
                        T,
                    ), 'lease release');
                } catch (error) {
                    // The TTL ends it anyway.
                    opts.logger?.warn(`cms-lease kind=release_error mobile=${masked(id)} error=${error instanceof Error ? error.message : String(error)}`);
                }
            },
        },
    };
}
