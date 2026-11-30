// Retire guard (2026-11-30): the connection manager records which session failed, and a client built on an
// explicit (pool) session is never shared with default (users-session) callers.
jest.mock('../../../../utils/withTimeout', () => ({
    withTimeout: jest.fn(async (fn: () => Promise<unknown>) => fn()),
}));
jest.mock('telegram/Helpers', () => {
    const actual = jest.requireActual('telegram/Helpers');
    return { ...actual, sleep: jest.fn().mockResolvedValue(undefined) };
});
jest.mock('../../../../utils', () => {
    const actual = jest.requireActual('../../../../utils');
    return { ...actual, getBotsServiceInstance: jest.fn(() => ({ sendMessageByCategory: jest.fn(async () => undefined) })) };
});
const built: Array<{ session: string; fail?: boolean }> = [];
let failNext: Error | null = null;
jest.mock('../../TelegramManager', () => jest.fn().mockImplementation((session: string) => {
    const err = failNext;
    failNext = null;
    built.push({ session });
    return {
        session,
        client: { connected: true, getMe: jest.fn().mockResolvedValue({ id: 1 }) },
        createClient: err ? jest.fn().mockRejectedValue(err) : jest.fn().mockResolvedValue(undefined),
        connected: jest.fn().mockReturnValue(true),
        destroy: jest.fn().mockResolvedValue(undefined),
    };
}));

import { CLIENT_BUSY_OTHER_SESSION, connectionManager } from '../connection-manager';

const usersService = {
    search: jest.fn().mockResolvedValue([{ mobile: '919000000020', session: 'users-B' }]),
    expireAccount: jest.fn().mockResolvedValue(undefined),
    defaultConnectVerdict: jest.fn().mockResolvedValue({ allow: true }),
} as any;

beforeEach(() => {
    built.length = 0;
    connectionManager.setUsersService(usersService);
    (connectionManager as any).isShuttingDown = false;
});
afterEach(async () => {
    for (const m of connectionManager.getClientList()) await connectionManager.unregisterClient(m);
    jest.clearAllMocks();
});

test('a permanent connect error passes the failed (users) session to expireAccount', async () => {
    failNext = new Error('AUTH_KEY_UNREGISTERED');
    await expect(connectionManager.getClient('919000000020')).rejects.toThrow('AUTH_KEY_UNREGISTERED');
    expect(usersService.expireAccount).toHaveBeenCalledWith('919000000020', expect.stringContaining('AUTH_KEY_UNREGISTERED'), undefined, { failedSession: 'users-B' });
    expect(connectionManager.lastSessionUsed('919000000020')).toEqual({ session: 'users-B', at: expect.any(Number) });
});

test('explicit session: built with it, no users lookup, failure evidence is that session', async () => {
    failNext = new Error('SESSION_REVOKED');
    await expect(connectionManager.getClient('919000000021', { session: 'pool-A' })).rejects.toThrow('SESSION_REVOKED');
    expect(built[0].session).toBe('pool-A');
    expect(usersService.search).not.toHaveBeenCalled();
    expect(usersService.expireAccount).toHaveBeenCalledWith('919000000021', expect.any(String), undefined, { failedSession: 'pool-A' });
    // Explicit connects never become the default evidence.
    expect(connectionManager.lastSessionUsed('919000000021')).toBeNull();
});

test('a pool-session client is never reused by a default caller, and vice versa', async () => {
    await connectionManager.getClient('919000000022', { session: 'pool-A', autoDisconnect: false });
    await expect(connectionManager.getClient('919000000022')).rejects.toThrow(CLIENT_BUSY_OTHER_SESSION);
    await connectionManager.unregisterClient('919000000022');
    await connectionManager.getClient('919000000022', { autoDisconnect: false });
    await expect(connectionManager.getClient('919000000022', { session: 'pool-A' })).rejects.toThrow(CLIENT_BUSY_OTHER_SESSION);
    expect(built.map((b) => b.session)).toEqual(['pool-A', 'users-B']);
});

// Hotfix 2026-11-30: users[0].session === the pool key while someone holds it. A default connect would be a second
// holder of the key tg-aut / promote run on (AUTH_KEY_DUPLICATED, then the guard retired a live account).
test('default connect refused when the users session is a held pool key; no client, no expire', async () => {
    usersService.search.mockResolvedValueOnce([{ mobile: '919000000023', session: 'pool-A' }]);
    usersService.defaultConnectVerdict.mockResolvedValueOnce({ allow: false, why: 'live_lease holder=live' });
    await expect(connectionManager.getClient('919000000023')).rejects.toThrow('POOL_KEY_DEFAULT_CONNECT_REFUSED');
    expect(usersService.defaultConnectVerdict).toHaveBeenCalledWith('919000000023', 'pool-A');
    expect(built).toEqual([]);
    expect(usersService.expireAccount).not.toHaveBeenCalled();
    expect(connectionManager.lastSessionUsed('919000000023')).toBeNull();
});

test('default connect: a verdict read error refuses too (fail closed), no client built', async () => {
    usersService.defaultConnectVerdict.mockRejectedValueOnce(new Error('not primary'));
    await expect(connectionManager.getClient('919000000024')).rejects.toThrow('not primary');
    expect(built).toEqual([]);
    expect(usersService.expireAccount).not.toHaveBeenCalled();
});

test('default connect allowed by the verdict still works', async () => {
    await connectionManager.getClient('919000000025', { autoDisconnect: false });
    expect(built.map((b) => b.session)).toEqual(['users-B']);
});

// yal-a0 re-review 2026-11-30 (P1): a default connect on a FREE pool key takes the CMS lease for the client's life.
// Before: the verdict only read "busy", so rotation / heal could lease the same key and open a second connection.
describe('default connect on a free pool key holds the CMS lease', () => {
    // In-memory accountLeases with the CAS the real store applies (free or expired only; release fenced on owner).
    function fakeLeaseDb() {
        const docs = new Map<string, any>();
        const coll = {
            updateOne: jest.fn(async (filter: any, update: any) => {
                const d = docs.get(filter._id);
                if (update.$setOnInsert) { if (!d) docs.set(filter._id, { _id: filter._id, ...update.$setOnInsert }); return { matchedCount: d ? 1 : 0 }; }
                if (!d || !d.holder || (filter['holder.owner'] && d.holder.owner !== filter['holder.owner']) || (filter.fence != null && d.fence !== filter.fence)) return { matchedCount: 0 };
                const set = update[0].$set;
                if ('holder' in set && set.holder === null) { d.holder = null; d.until = new Date(); } else d.until = new Date(Date.now() + 120_000);
                return { matchedCount: 1 };
            }),
            findOneAndUpdate: jest.fn(async (filter: any, update: any) => {
                const d = docs.get(filter._id);
                if (!d || (d.holder && d.until > new Date())) return null;
                const prev = { ...d };
                d.fence = (d.fence ?? 0) + 1;
                d.holder = update[0].$set.holder.$literal;
                d.until = new Date(Date.now() + 120_000);
                return prev;
            }),
            findOne: jest.fn(async (filter: any) => docs.get(filter._id) ?? null),
        };
        return { db: { collection: () => coll }, docs };
    }

    const M = '919000000031';
    let lease: typeof import('../../../shared/cms-pool-lease');
    let store: ReturnType<typeof fakeLeaseDb>;
    beforeEach(async () => {
        lease = await import('../../../shared/cms-pool-lease');
        store = fakeLeaseDb();
        usersService.search.mockResolvedValue([{ mobile: M, session: 'pool-A' }]);
        // Free pool key: the real verdict acquires the lease on the store (users.service.defaultConnectVerdict).
        usersService.defaultConnectVerdict.mockImplementation(async (mobile: string) => {
            const a = await lease.acquireCmsPoolLease(store.db as any, mobile);
            return a.ok ? { allow: true, lease: a.lease } : { allow: false, why: `cms_lease_${a.reason}` };
        });
    });
    afterEach(() => {
        usersService.search.mockResolvedValue([{ mobile: '919000000020', session: 'users-B' }]);
        usersService.defaultConnectVerdict.mockReset().mockResolvedValue({ allow: true });
    });

    test('order: default connect first, rotation second -> rotation gets no lease, so no second connection', async () => {
        await connectionManager.getClient(M, { autoDisconnect: false });
        expect(built.map((b) => b.session)).toEqual(['pool-A']);
        // Rotation / heal take the lease before createVerifiedSessionClient: held -> they skip, nothing connects.
        const rotation = await lease.acquireCmsPoolLease(store.db as any, M);
        expect(rotation).toMatchObject({ ok: false, reason: 'held' });
        // A second default caller reuses the one client; it never builds another.
        await connectionManager.getClient(M, { autoDisconnect: false });
        expect(built).toHaveLength(1);
        // Clean disconnect: the lease is given back, rotation can run.
        await expect(connectionManager.disconnectClient(M)).resolves.toBe(true);
        const after = await lease.acquireCmsPoolLease(store.db as any, M);
        expect(after.ok).toBe(true);
        await after.lease?.release();
    });

    test('L3: destroy timed out -> the lease is NOT released (left to its TTL)', async () => {
        const mgr: any = await connectionManager.getClient(M, { autoDisconnect: false });
        mgr.destroy = jest.fn().mockRejectedValue(new Error('Client destroy timeout'));
        await expect(connectionManager.disconnectClient(M)).resolves.toBe(false);
        expect(store.docs.get(M).holder).toMatchObject({ kind: 'cms' });
        expect(await lease.acquireCmsPoolLease(store.db as any, M)).toMatchObject({ ok: false, reason: 'held' });
    });

    test('lease lost -> the default client is unregistered', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        try {
            await connectionManager.getClient(M, { autoDisconnect: false });
            expect(connectionManager.hasClient(M)).toBe(true);
            store.docs.get(M).holder = { kind: 'live', owner: 'tg-aut' }; // someone took it over: the renewal matches nothing
            await jest.advanceTimersByTimeAsync(61_000);
            expect(connectionManager.hasClient(M)).toBe(false);
        } finally {
            jest.useRealTimers();
        }
    });
});

// Codex b2-r3 P1s: a lease lost while the build is pending, and a teardown that cannot be verified.
describe('default-connect lease: pending build and unverified teardown', () => {
    const M = '919000000035';
    function fakeLease() {
        const handlers: Array<() => unknown> = [];
        const l: any = {
            lost: false,
            onLost: jest.fn((fn: () => unknown) => { handlers.push(fn); }),
            release: jest.fn(async () => undefined),
            abandon: jest.fn(),
            lose() { l.lost = true; handlers.forEach((fn) => fn()); },
        };
        return l;
    }
    afterEach(() => {
        usersService.search.mockResolvedValue([{ mobile: '919000000020', session: 'users-B' }]);
        usersService.defaultConnectVerdict.mockReset().mockResolvedValue({ allow: true });
    });

    test('lease lost while createClient is pending: the late client is destroyed, never registered, never returned', async () => {
        const lease = fakeLease();
        usersService.search.mockResolvedValue([{ mobile: M, session: 'pool-A' }]);
        usersService.defaultConnectVerdict.mockResolvedValue({ allow: true, lease });
        const TM = jest.requireMock('../../TelegramManager') as jest.Mock;
        let finishBuild!: () => void;
        const destroy = jest.fn().mockResolvedValue(undefined);
        TM.mockImplementationOnce((session: string) => ({
            session,
            client: { connected: true, getMe: jest.fn().mockResolvedValue({ id: 1 }) },
            createClient: jest.fn(() => new Promise<void>((r) => { finishBuild = r; })),
            connected: jest.fn().mockReturnValue(true),
            destroy,
        }));
        const pending = connectionManager.getClient(M, { autoDisconnect: false });
        const settled = expect(pending).rejects.toThrow('CMS_LEASE_LOST_DURING_CONNECT');
        await new Promise((r) => setImmediate(r));
        lease.lose(); // renewal failed mid-build
        await new Promise((r) => setImmediate(r));
        expect(destroy).toHaveBeenCalled(); // codex b2-r4: closed at once, not after the build settles
        finishBuild();
        await settled;
        expect(destroy).toHaveBeenCalled();
        expect(connectionManager.hasClient(M)).toBe(false);
        expect(connectionManager.getClientList()).not.toContain(M);
        expect(usersService.expireAccount).not.toHaveBeenCalled();
        expect(lease.release).toHaveBeenCalledTimes(1); // teardown verified
    });

    test('teardown not verified (destroy and sender fallback failed): lease abandoned, not released; flag reported once', async () => {
        const lease = fakeLease();
        usersService.search.mockResolvedValue([{ mobile: M, session: 'pool-A' }]);
        usersService.defaultConnectVerdict.mockResolvedValue({ allow: true, lease });
        const mgr: any = await connectionManager.getClient(M, { autoDisconnect: false });
        mgr.destroy = jest.fn(async () => { mgr.lastDestroyOk = false; });
        await expect(connectionManager.disconnectClient(M)).resolves.toBe(false);
        expect(lease.release).not.toHaveBeenCalled();
        expect(lease.abandon).toHaveBeenCalledTimes(1);
        expect(connectionManager.takeTeardownFailure(M)).toBe(true);
        expect(connectionManager.takeTeardownFailure(M)).toBe(false);
    });
});
