// CMS lease on a pool session (2026-11-30): the doc CMS writes must look held to tg-platform's lease CAS
// (tg-db account-leases.repository.ts: held = holder != null and until > $$NOW).
import { acquireCmsPoolLease, CMS_LEASE_HOLDER, CMS_LEASE_MAX_LIFETIME_MS, CMS_LEASE_TTL_MS, LIVE_HOLDER_RECENT_EXPR, LIVE_RECENT_RENEW_MS } from '../cms-pool-lease';
import { checkPoolSessionInUse } from '../pool-session-in-use';
import { BUFFER_PROFILE, ONBOARDING_PACING, PROMOTE_PROFILE } from '../onboarding/pool-profile';
import { CONNECTION_CLEANUP_INTERVAL_MS, CONNECTION_IDLE_TIMEOUT_MS } from '../../Telegram/utils/connection-manager';

function makeColl(opts: { prev?: unknown; insertError?: unknown; current?: unknown } = {}) {
    const updateOne = jest.fn(async (..._a: unknown[]) => {
        if (opts.insertError && updateOne.mock.calls.length === 1) throw opts.insertError;
        return { matchedCount: 1 };
    });
    const findOneAndUpdate = jest.fn(async (..._a: unknown[]) => (opts.prev === undefined ? { _id: '919876543210', holder: null, fence: 4 } : opts.prev));
    const findOne = jest.fn(async (..._a: unknown[]) => opts.current ?? null);
    const db = { collection: jest.fn(() => ({ updateOne, findOneAndUpdate, findOne })) };
    return { db, updateOne, findOneAndUpdate, findOne };
}

describe('acquireCmsPoolLease', () => {
    it('writes the tg-core lease shape: canonical _id, cms holder, Mongo-clock until, fence +1', async () => {
        const { db, updateOne, findOneAndUpdate } = makeColl();
        const r = await acquireCmsPoolLease(db, '+919876543210');
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.lease.fence).toBe(5);
        const [insFilter, insUpdate, insOpts] = updateOne.mock.calls[0] as any[];
        expect(insFilter).toEqual({ _id: '919876543210' });
        expect(insUpdate.$setOnInsert).toMatchObject({ holder: null, until: null, fence: 0, preemptRequested: null });
        expect(insOpts.upsert).toBe(true);
        const [filter, pipeline, fOpts] = findOneAndUpdate.mock.calls[0] as any[];
        expect(filter).toEqual({ _id: '919876543210', $or: [{ holder: null }, { $expr: { $and: [{ $lte: ['$until', '$$NOW'] }, { $not: [LIVE_HOLDER_RECENT_EXPR] }] } }] });
        expect(pipeline[0].$set).toEqual({
            fence: { $add: [{ $ifNull: ['$fence', 0] }, 1] },
            acquiredAt: '$$NOW',
            holder: { $literal: { kind: 'cms', owner: CMS_LEASE_HOLDER.owner, app: 'cms' } },
            until: { $add: ['$$NOW', CMS_LEASE_TTL_MS] },
            renewedAt: '$$NOW',
            preemptRequested: null,
        });
        expect(pipeline[1].$set.gcAt.$max).toHaveLength(3);
        expect(fOpts.returnDocument).toBe('before');
        expect(CMS_LEASE_HOLDER.owner).toMatch(/^cms:[^:]+:\d+:[0-9a-f-]{36}$/);
        expect(CMS_LEASE_TTL_MS).toBe(120_000);

        await r.lease.release();
        const [relFilter, relPipeline] = updateOne.mock.calls[1] as any[];
        expect(relFilter).toEqual({ _id: '919876543210', 'holder.owner': CMS_LEASE_HOLDER.owner, fence: 5 });
        expect(relPipeline[0].$set).toEqual({ holder: null, until: '$$NOW', preemptRequested: null });
        await r.lease.release();
        expect(updateOne).toHaveBeenCalledTimes(2);
    });

    it('held by a live tg holder: no lease', async () => {
        const { db } = makeColl({ prev: null, current: { holder: { kind: 'live', app: 'promote' } } });
        await expect(acquireCmsPoolLease(db, '919876543210')).resolves.toEqual({ ok: false, reason: 'held', detail: 'holder=live/promote' });
    });

    it('a concurrent insert (E11000) is fine; a store error is not', async () => {
        const dup = makeColl({ insertError: Object.assign(new Error('E11000 duplicate key'), { code: 11000 }) });
        expect((await acquireCmsPoolLease(dup.db, '919876543210')).ok).toBe(true);
        const bad = makeColl({ insertError: new Error('not primary') });
        await expect(acquireCmsPoolLease(bad.db, '919876543210')).resolves.toMatchObject({ ok: false, reason: 'store_error' });
        await expect(acquireCmsPoolLease(null, '919876543210')).resolves.toMatchObject({ ok: false, reason: 'store_error' });
    });

    it('renews on the Mongo clock while held', async () => {
        jest.useFakeTimers();
        try {
            const { db, updateOne } = makeColl();
            const r = await acquireCmsPoolLease(db, '919876543210', { renewMs: 1000 });
            jest.advanceTimersByTime(1000);
            const [filter, pipeline] = updateOne.mock.calls[1] as any[];
            expect(filter).toEqual({ _id: '919876543210', 'holder.owner': CMS_LEASE_HOLDER.owner, fence: 5, $expr: { $gt: ['$until', '$$NOW'] } });
            expect(pipeline[0].$set.until).toEqual({ $add: ['$$NOW', CMS_LEASE_TTL_MS] });
            if (r.ok) await r.lease.release();
        } finally {
            jest.useRealTimers();
        }
    });
});

// Codex review 2026-11-30: a lost lease must stop the caller's connection before another holder can take the key.
describe('lease loss', () => {
    afterEach(() => jest.useRealTimers());
    const tick = async (ms: number) => { jest.advanceTimersByTime(ms); for (let i = 0; i < 5; i++) await Promise.resolve(); };

    it('a renewal that matches nothing: lost, the disconnect handler runs once', async () => {
        jest.useFakeTimers();
        const { db, updateOne } = makeColl();
        const r = await acquireCmsPoolLease(db, '919876543210', { ttlMs: 120_000, renewMs: 60_000 });
        const disconnect = jest.fn();
        r.lease!.onLost(disconnect);
        updateOne.mockResolvedValueOnce({ matchedCount: 0 });
        await tick(60_000);
        expect(r.lease!.lost).toBe(true);
        expect(disconnect).toHaveBeenCalledTimes(1);
        await tick(60_000);
        expect(disconnect).toHaveBeenCalledTimes(1);
        await r.lease!.release();
    });

    it('renewals keep failing past ttl - renew: lost', async () => {
        jest.useFakeTimers();
        const { db, updateOne } = makeColl();
        const r = await acquireCmsPoolLease(db, '919876543210', { ttlMs: 120_000, renewMs: 60_000 });
        const disconnect = jest.fn();
        r.lease!.onLost(disconnect);
        updateOne.mockRejectedValueOnce(new Error('store down'));
        await tick(60_000);
        expect(disconnect).toHaveBeenCalledTimes(1);
        await r.lease!.release();
    });

    it('healthy renewals: never lost; a handler registered after loss runs at once', async () => {
        jest.useFakeTimers();
        const { db, updateOne } = makeColl();
        const r = await acquireCmsPoolLease(db, '919876543210', { ttlMs: 120_000, renewMs: 60_000 });
        const disconnect = jest.fn();
        r.lease!.onLost(disconnect);
        await tick(180_000);
        expect(disconnect).not.toHaveBeenCalled();
        updateOne.mockResolvedValueOnce({ matchedCount: 0 });
        await tick(60_000);
        const late = jest.fn();
        r.lease!.onLost(late);
        expect(late).toHaveBeenCalledTimes(1);
        await r.lease!.release();
    });

    // 2026-12-01: the cap must outlast a CMS join round (one connect, up to 4 joins, 90-180 s apart). At 5 min it cut
    // rounds mid-way (79 max_lifetime cuts in live logs, each a needless reconnect).
    it('the cap is derived from the join config: max joins per round x max gap + 60 s (13 min today), above idle + cleanup tick', () => {
        const joins = Math.max(BUFFER_PROFILE.joinsPerMobilePerRound, PROMOTE_PROFILE.joinsPerMobilePerRound);
        expect(CMS_LEASE_MAX_LIFETIME_MS).toBe(joins * ONBOARDING_PACING.joinSweep.betweenJoins.max + 60_000);
        expect(CMS_LEASE_MAX_LIFETIME_MS).toBe(13 * 60_000);
        expect(CMS_LEASE_MAX_LIFETIME_MS).toBeGreaterThan(CONNECTION_IDLE_TIMEOUT_MS + CONNECTION_CLEANUP_INTERVAL_MS);
    });

    it('a lease held for the longest join round (4 joins at the max 180 s wait) is not cut', async () => {
        jest.useFakeTimers();
        const { db } = makeColl();
        const r = await acquireCmsPoolLease(db, '919876543210');
        const disconnect = jest.fn();
        r.lease!.onLost(disconnect);
        await tick(4 * 180_000);
        expect(r.lease!.lost).toBe(false);
        expect(disconnect).not.toHaveBeenCalled();
        await r.lease!.release();
    });

    it('M2: a lease held past the lifetime cap is cut once and never renewed after', async () => {
        jest.useFakeTimers();
        const { db, updateOne } = makeColl();
        const r = await acquireCmsPoolLease(db, '919876543210');
        const disconnect = jest.fn();
        r.lease!.onLost(disconnect);
        await tick(CMS_LEASE_MAX_LIFETIME_MS - 60_000);
        expect(disconnect).not.toHaveBeenCalled();
        const renewsBefore = updateOne.mock.calls.length;
        await tick(60_000);
        expect(r.lease!.lost).toBe(true);
        expect(disconnect).toHaveBeenCalledTimes(1);
        await tick(5 * 60_000);
        expect(updateOne.mock.calls.length).toBe(renewsBefore); // no renewal at or after the cap
        await r.lease!.release();
    });

    it('L3: abandon stops renewing and writes nothing (the TTL ends the lease)', async () => {
        jest.useFakeTimers();
        const { db, updateOne } = makeColl();
        const r = await acquireCmsPoolLease(db, '919876543210', { ttlMs: 120_000, renewMs: 60_000 });
        const writes = updateOne.mock.calls.length;
        r.lease!.abandon();
        await tick(180_000);
        await r.lease!.release();
        expect(updateOne.mock.calls.length).toBe(writes);
    });
});

// Fixture copied from tg-platform 135ccc3a: packages/tg-core/src/account-lease/types.ts (LeaseHolder, LeaseRecord)
// and lease.ts (isCmsHolder). tg waits on a held lease when isCmsHolder(holder) and until > now.
namespace TgCoreFixture {
    export type LeaseKind = 'live' | 'parked' | 'cms';
    export interface LeaseHolder { kind: LeaseKind; owner: string; app: 'tg-aut' | 'promote' | 'cms'; clientId?: string; build?: string }
    export interface LeaseRecord {
        mobile: string; holder: LeaseHolder | null; until: Date | null; fence: number;
        preemptRequested: { by: LeaseHolder; at: Date } | null;
        floodUntil: Date | null; floodCount: number; peerFloodAt: Date | null;
    }
    export function isCmsHolder(holder: LeaseHolder | null | undefined): boolean {
        if (!holder) return false;
        return (holder.app as string) === 'cms' || (holder.kind as string) === 'cms';
    }
}

describe('CMS lease doc matches the tg-core lease shape', () => {
    it('the doc after acquire is a held tg-core LeaseRecord with a cms holder', async () => {
        const { db, findOneAndUpdate } = makeColl({ prev: { _id: '919876543210', holder: null, until: null, fence: 4, preemptRequested: null, floodUntil: null, floodCount: 0, peerFloodAt: null } });
        const r = await acquireCmsPoolLease(db, '+91 98765 43210'.replace(/\s/g, ''));
        expect(r.ok).toBe(true);
        if (r.ok) await r.lease.release();

        // Apply the acquire pipeline's first $set to the stored doc, as Mongo would at NOW.
        const NOW = new Date('2026-11-30T10:00:00Z');
        const before: Record<string, any> = { _id: '919876543210', holder: null, until: null, fence: 4, preemptRequested: null, floodUntil: null, floodCount: 0, peerFloodAt: null };
        const evalExpr = (e: any): any => {
            if (e === '$$NOW') return NOW;
            if (typeof e === 'string' && e.startsWith('$')) return before[e.slice(1)];
            if (e && typeof e === 'object' && !(e instanceof Date)) {
                if ('$literal' in e) return e.$literal;
                if ('$ifNull' in e) { const v = evalExpr(e.$ifNull[0]); return v ?? evalExpr(e.$ifNull[1]); }
                if ('$add' in e) {
                    const parts = e.$add.map(evalExpr);
                    const d = parts.find((p: unknown) => p instanceof Date);
                    const sum = parts.reduce((s: number, p: any) => s + (p instanceof Date ? p.getTime() : p), 0);
                    return d ? new Date(sum) : sum;
                }
                throw new Error(`unhandled expr ${JSON.stringify(e)}`);
            }
            return e;
        };
        const [filter, pipeline] = findOneAndUpdate.mock.calls[0] as any[];
        const after: Record<string, any> = { ...before };
        for (const [k, v] of Object.entries(pipeline[0].$set)) after[k] = evalExpr(v);

        const record: TgCoreFixture.LeaseRecord = {
            mobile: after._id, holder: after.holder, until: after.until, fence: after.fence,
            preemptRequested: after.preemptRequested, floodUntil: after.floodUntil, floodCount: after.floodCount, peerFloodAt: after.peerFloodAt,
        };
        expect(filter._id).toBe('919876543210');
        expect(record.mobile).toMatch(/^[1-9]\d{6,14}$/);
        expect(Object.keys(record.holder!).sort()).toEqual(['app', 'kind', 'owner']);
        expect(record.holder).toEqual({ kind: 'cms', owner: expect.stringMatching(/^cms:/), app: 'cms' });
        expect(TgCoreFixture.isCmsHolder(record.holder)).toBe(true);
        expect(record.until).toBeInstanceOf(Date);
        expect(record.until!.getTime() - NOW.getTime()).toBe(CMS_LEASE_TTL_MS);
        expect(record.until!.getTime()).toBeGreaterThan(NOW.getTime()); // held from tg's view
        expect(record.fence).toBe(5);
        expect(record.preemptRequested).toBeNull();
        expect(after.acquiredAt).toEqual(NOW);
        expect(after.renewedAt).toEqual(NOW);
        // tg waits up to CMS_LEASE_WAIT_MS = 150 s for a cms holder; the TTL stays below it.
        expect(CMS_LEASE_TTL_MS).toBeLessThan(150_000);
    });
});

// Hotfix 2026-11-30: an expired `live` lease renewed in the last 30 min is still busy. CMS never takes it over.
describe('recently renewed live holder', () => {
    it('the take-over branch excludes a live holder renewed within 30 min', async () => {
        const { db, findOneAndUpdate } = makeColl();
        await acquireCmsPoolLease(db, '919876543210').then((r) => r.lease?.release());
        const [filter] = findOneAndUpdate.mock.calls[0] as any[];
        const expired = filter.$or[1].$expr.$and;
        expect(expired[0]).toEqual({ $lte: ['$until', '$$NOW'] });
        expect(expired[1]).toEqual({ $not: [LIVE_HOLDER_RECENT_EXPR] });
        expect(LIVE_HOLDER_RECENT_EXPR).toEqual({
            $and: [
                { $eq: ['$holder.kind', 'live'] },
                { $gt: [{ $ifNull: ['$renewedAt', new Date(0)] }, { $subtract: ['$$NOW', LIVE_RECENT_RENEW_MS] }] },
            ],
        });
        expect(LIVE_RECENT_RENEW_MS).toBe(30 * 60 * 1000);
    });

    it('the in-use read counts a recently renewed live holder as busy', async () => {
        const findOne = jest.fn(async (..._a: unknown[]) => ({ holder: { kind: 'live' } }));
        const db = { collection: jest.fn(() => ({ findOne })) };
        await expect(checkPoolSessionInUse(db as any, '919876543210', { inUse: false })).resolves.toMatchObject({ busy: true, reason: 'live_lease' });
        const [filter] = findOne.mock.calls[0] as any[];
        expect(filter.$expr).toEqual({ $or: [{ $gt: ['$until', '$$NOW'] }, LIVE_HOLDER_RECENT_EXPR] });
    });
});
