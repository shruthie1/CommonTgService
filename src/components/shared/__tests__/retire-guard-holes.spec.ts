// Retire-guard holes (audit 2026-11-30). Each test fails on the code before this fix:
//   1. healDeadSessions retired on a transient / null pool check and on a users-session createSession failure.
//   2. the deactivateClient cascade expired every users doc (a live backup too) with a token-free reason.
//   3. rotateSession threw with no failed session (dead pool key -> wrong evidence; dead backup -> never rotates).
//   4. a token-free reason bypassed the guard.
//   7. CMS connected the pool key with no accountLeases lease.
jest.mock('telegram/Helpers', () => ({ ...jest.requireActual('telegram/Helpers'), sleep: jest.fn(async () => undefined) }));
jest.mock('../../../utils/fetchWithTimeout', () => ({ fetchWithTimeout: jest.fn(async () => ({ ok: true })) }));
jest.mock('../../../utils/logbots', () => ({ notifbot: jest.fn(() => 'https://example.test/mock-bot') }));
jest.mock('../warmup-phases', () => {
    const actual = jest.requireActual('../warmup-phases');
    return { ...actual, getWarmupPhaseAction: jest.fn((...args: unknown[]) => (global as any).__warmupAction ?? actual.getWarmupPhaseAction(...args)) };
});

import { BaseClientDocument, BaseClientService, ClientConfig, NEW_LOGIN_SESSION } from '../base-client.service';
import { connectionManager } from '../../Telegram/utils/connection-manager';
import { decidePoolRetire, failedSessionOf, withFailedSession } from '../session-retire-guard';
import { WarmupPhase } from '../warmup-phases';
import { CMS_LEASE_HOLDER } from '../cms-pool-lease';

const POOL = 'pool-session-A';
const USERS = 'users-session-B';
const M = '919000000101';
const flush = () => new Promise((resolve) => setImmediate(resolve));
const rpc = (code: string) => Object.assign(new Error(code), { errorMessage: code, code: 401 });

/** accountLeases (in-use read + CMS lease CAS), parked collections, role events. */
function makeDb(opts: { liveLease?: unknown; leaseFree?: boolean } = {}) {
    const insertOne = jest.fn(async () => ({ acknowledged: true }));
    const leases = {
        findOne: jest.fn(async () => opts.liveLease ?? null),
        updateOne: jest.fn(async (..._a: any[]) => ({ matchedCount: 1 })),
        findOneAndUpdate: jest.fn(async (..._a: any[]): Promise<any> => (opts.leaseFree === false ? null : { _id: M, holder: null, fence: 0 })),
    };
    const db = {
        collection: jest.fn((name: string) => {
            if (name === 'accountRoleEvents') return { insertOne };
            if (name === 'accountLeases') return leases;
            return { findOne: jest.fn(async () => null) };
        }),
    };
    return { db, insertOne, leases };
}

class HoleService extends BaseClientService<BaseClientDocument> {
    public readonly updateMock = jest.fn(async (mobile: string, dto: any) => ({ mobile, clientId: 'c1', ...dto }));
    public readonly users: { expireAccount: jest.Mock; findByMobileAnyStatus: jest.Mock; search: jest.Mock; replaceSessionOfRow: jest.Mock; liveRowHoldsSession: jest.Mock };
    public readonly sessions: { createSession: jest.Mock };
    public readonly tg: { createNewSession: jest.Mock };
    constructor(private readonly mockModel: any, public poolDoc: any) {
        const users = {
            expireAccount: jest.fn(async () => undefined),
            findByMobileAnyStatus: jest.fn(async () => []),
            search: jest.fn(async () => [{ mobile: M, session: USERS, tgId: '77' }]),
            replaceSessionOfRow: jest.fn(async () => true),
            liveRowHoldsSession: jest.fn(async () => true),
        };
        const sessions = { createSession: jest.fn() };
        const tg = { createNewSession: jest.fn() };
        super(tg as any, users as any, {} as any, {} as any, {} as any, sessions as any,
            { sendMessageByCategory: jest.fn(async () => undefined) } as any, 'HoleService');
        this.users = users;
        this.sessions = sessions;
        this.tg = tg;
    }
    protected otherPoolModel(): any { return null; }
    get model(): any { return this.mockModel; }
    get clientType(): 'buffer' | 'promote' { return 'buffer'; }
    get config(): ClientConfig { return { operationalChannelThreshold: 1 } as ClientConfig; }
    async updateUsername(): Promise<number> { return 0; }
    async findOne(): Promise<any> { return this.poolDoc; }
    async update(mobile: string, dto: any, opts?: { onBeforeStatus?: (s: string | null) => void }): Promise<any> {
        const after = await this.updateMock(mobile, dto);
        opts?.onBeforeStatus?.(this.poolDoc?.status ?? null);
        return after;
    }
}

const statusWrites = (svc: HoleService) => svc.updateMock.mock.calls.filter(([, dto]) => 'status' in dto);
const fakeClient = () => ({ destroy: jest.fn(async () => undefined) });

function healModel(db: unknown, docs: Array<{ mobile: string; session: string }>) {
    return { db, find: jest.fn(() => ({ select: () => ({ exec: async () => docs }) })) };
}

afterEach(() => {
    jest.restoreAllMocks();
    delete (global as any).__warmupAction;
});

describe('1. healDeadSessions retires only on a permanent pool-key error', () => {
    function heal(opts: { verify: () => Promise<unknown>; create?: unknown; leaseFree?: boolean; liveLease?: unknown }) {
        const { db, leases } = makeDb({ leaseFree: opts.leaseFree, liveLease: opts.liveLease });
        const svc = new HoleService(healModel(db, [{ mobile: M, session: POOL }]), { mobile: M, status: 'active', session: POOL });
        const verify = jest.spyOn(svc as any, 'createVerifiedSessionClient').mockImplementation(opts.verify as any);
        svc.sessions.createSession.mockImplementation(async () => opts.create ?? { success: false, error: 'All SessionManager strategies failed', retryable: false });
        jest.spyOn(connectionManager, 'lastSessionUsed').mockReturnValue(null);
        return { svc, verify, leases };
    }

    it('null pool check (transient / mismatch): skip, no createSession, no retire', async () => {
        const { svc } = heal({ verify: async () => null });
        const res = await svc.healDeadSessions();
        expect(res.deactivated).toBe(0);
        expect(res.skipped).toBe(1);
        expect(svc.sessions.createSession).not.toHaveBeenCalled();
        expect(statusWrites(svc)).toEqual([]);
        expect(svc.users.expireAccount).not.toHaveBeenCalled();
    });

    it('transient error from the pool check: skip and report', async () => {
        const { svc } = heal({ verify: async () => { throw new Error('Connection timed out'); } });
        const res = await svc.healDeadSessions();
        expect(res.deactivated).toBe(0);
        expect(res.skipped).toBe(1);
        expect(res.errors).toEqual([expect.objectContaining({ mobile: M, action: 'skipped (pool check not permanent)' })]);
        expect(svc.sessions.createSession).not.toHaveBeenCalled();
        expect(statusWrites(svc)).toEqual([]);
    });

    it('permanent pool-key error, users-session createSession fails with AUTH_KEY: retire on the POOL error with pool evidence', async () => {
        const { svc } = heal({
            verify: async () => { throw rpc('AUTH_KEY_UNREGISTERED'); },
            create: { success: false, error: 'SESSION_REVOKED', retryable: false },
        });
        const res = await svc.healDeadSessions();
        expect(res.deactivated).toBe(1);
        const [[, dto]] = statusWrites(svc);
        expect(dto.status).toBe('inactive');
        expect(dto.message).toMatch(/AUTH_KEY_UNREGISTERED/);
        expect(dto.message).not.toMatch(/SESSION_REVOKED/);
        // Cascade (2): only the users docs holding the pool key, never a token-free reason.
        expect(svc.users.expireAccount).toHaveBeenCalledWith(M, expect.stringMatching(/AUTH_KEY_UNREGISTERED/), undefined, { failedSession: POOL });
    });

    it('permanent pool-key error, retryable createSession: skip', async () => {
        const { svc } = heal({
            verify: async () => { throw rpc('AUTH_KEY_UNREGISTERED'); },
            create: { success: false, error: 'Session creation already in progress', retryable: true },
        });
        const res = await svc.healDeadSessions();
        expect(res.deactivated).toBe(0);
        expect(statusWrites(svc)).toEqual([]);
    });

    it('a createSession that throws never retires on its own error', async () => {
        const { svc } = heal({ verify: async () => null });
        svc.sessions.createSession.mockRejectedValue(rpc('AUTH_KEY_UNREGISTERED'));
        const res = await svc.healDeadSessions();
        expect(res.deactivated).toBe(0);
        expect(statusWrites(svc)).toEqual([]);
    });

    it('7: the pool check runs under a cms lease and releases it', async () => {
        const { svc, leases } = heal({ verify: async () => fakeClient() });
        const res = await svc.healDeadSessions();
        expect(res.healthy).toBe(1);
        const acquire = leases.findOneAndUpdate.mock.calls[0] as any[];
        expect(acquire[1][0].$set.holder).toEqual({ $literal: { kind: 'cms', owner: CMS_LEASE_HOLDER.owner, app: 'cms' } });
        const release = leases.updateOne.mock.calls.find((c: any[]) => Array.isArray(c[1]) && c[1][0].$set.holder === null);
        expect(release).toBeDefined();
    });

    it('7: lease held by tg-platform: skip, no connect', async () => {
        const { svc, verify } = heal({ verify: async () => fakeClient(), leaseFree: false });
        const res = await svc.healDeadSessions();
        expect(res.skipped).toBe(1);
        expect(verify).not.toHaveBeenCalled();
    });
});

describe('2. deactivateClient cascade keeps the reason and evidence', () => {
    it('pool key dead: expireAccount gets the session-scoped reason and the pool session, not a token-free reason', async () => {
        const { db } = makeDb();
        const svc = new HoleService({ db }, { mobile: M, status: 'active', session: POOL });
        const ok = await (svc as any).deactivateClient(M, 'Health check failed: AUTH_KEY_UNREGISTERED', { permanent: true, evidence: { failedSession: POOL } });
        expect(ok).toBe(true);
        expect(svc.users.expireAccount).toHaveBeenCalledTimes(1);
        expect(svc.users.expireAccount).toHaveBeenCalledWith(M, 'Health check failed: AUTH_KEY_UNREGISTERED', undefined, { failedSession: POOL });
    });

    it('foreign 2FA: still an account-level retirement', async () => {
        const { db } = makeDb();
        const svc = new HoleService({ db }, { mobile: M, status: 'active', session: POOL });
        await (svc as any).dropForeign2fa(M, 'test');
        expect(statusWrites(svc)[0][1].status).toBe('inactive');
        expect(svc.users.expireAccount).toHaveBeenCalledWith(M, expect.stringMatching(/foreign_2fa/), undefined, { accountWide: true });
    });
});

describe('3. rotateSession names the failed session', () => {
    function rotation(opts: { verify: (m: string, s: string) => Promise<unknown>; leaseFree?: boolean }) {
        const { db, leases } = makeDb({ leaseFree: opts.leaseFree });
        const doc = {
            mobile: M, status: 'active', inUse: false, session: POOL, warmupPhase: WarmupPhase.READY, channels: 300,
        };
        const model = { db, findOne: jest.fn(() => ({ lean: () => ({ exec: async () => ({ session: POOL }) }) })) };
        const svc = new HoleService(model, doc);
        jest.spyOn(svc as any, 'getMissingReadyRotationPrerequisites').mockReturnValue([]);
        jest.spyOn(svc as any, 'safeUnregisterClient').mockResolvedValue(undefined);
        jest.spyOn(svc as any, 'verifySessionAuthorizations').mockResolvedValue(undefined);
        const verify = jest.spyOn(svc as any, 'createVerifiedSessionClient').mockImplementation(opts.verify as any);
        return { svc, verify, leases };
    }

    it('A: dead pool key -> the error carries the pool session', async () => {
        const { svc } = rotation({ verify: async () => { throw rpc('AUTH_KEY_UNREGISTERED'); } });
        const err = await svc.rotateSession(M).then(() => null, (e) => e);
        expect(err).toBeTruthy();
        expect(failedSessionOf(err)).toBe(POOL);
    });

    it('B: dead users backup -> a fresh backup from the live pool client, rotation completes', async () => {
        const active = fakeClient();
        const { svc } = rotation({
            verify: async (_m, s) => {
                if (s === POOL) return active;
                throw rpc('AUTH_KEY_UNREGISTERED');
            },
        });
        const fromClient = jest.spyOn(svc as any, 'createSessionFromClient').mockResolvedValue('fresh-backup-C');
        await expect(svc.rotateSession(M)).resolves.toBe(true);
        expect(fromClient).toHaveBeenCalledWith(M, active);
        expect(svc.tg.createNewSession).not.toHaveBeenCalled();
        expect(svc.users.replaceSessionOfRow).toHaveBeenCalledWith(M, USERS, 'fresh-backup-C', '77');
        expect(svc.updateMock).toHaveBeenCalledWith(M, expect.objectContaining({ warmupPhase: WarmupPhase.SESSION_ROTATED }));
    });

    it('B: an account-wide error on the backup still fails the rotation (thrown)', async () => {
        const { svc } = rotation({
            verify: async (_m, s) => {
                if (s === POOL) return fakeClient();
                throw rpc('USER_DEACTIVATED_BAN');
            },
        });
        await expect(svc.rotateSession(M)).rejects.toThrow('USER_DEACTIVATED_BAN');
    });

    it('7: lease held -> skipped (null), no connect', async () => {
        const { svc, verify } = rotation({ verify: async () => fakeClient(), leaseFree: false });
        await expect(svc.rotateSession(M)).resolves.toBeNull();
        expect(verify).not.toHaveBeenCalled();
    });

    it('READY rotation catch retires with the carried pool session; a backup-session error is refused', async () => {
        for (const [failed, expectRetire] of [[POOL, true], [USERS, false]] as const) {
            const { db } = makeDb();
            const doc: any = { mobile: M, status: 'active', inUse: false, session: POOL, warmupPhase: WarmupPhase.READY, channels: 300 };
            const svc = new HoleService({ db }, doc);
            jest.spyOn(connectionManager, 'lastSessionUsed').mockReturnValue(null);
            jest.spyOn(svc as any, 'getMissingReadyRotationPrerequisites').mockReturnValue([]);
            jest.spyOn(svc as any, 'isOnCooldown').mockReturnValue(false);
            (global as any).__warmupAction = { phase: WarmupPhase.READY, action: 'rotate_session' };
            jest.spyOn(svc, 'rotateSession').mockRejectedValue(withFailedSession(rpc('AUTH_KEY_UNREGISTERED'), failed));
            await (svc as any).processReadyRotation(doc, { clientId: 'c1' });
            const inactive = statusWrites(svc).filter(([, d]) => d.status === 'inactive');
            expect(inactive.length > 0).toBe(expectRetire);
        }
    });
});

describe('4. a token-free reason cannot retire a pool doc', () => {
    it('guard: unscoped reason refused without operator / account-wide verdict / pool evidence', () => {
        expect(decidePoolRetire({ reason: 'Client retired (permanent failure)', poolSession: POOL })).toEqual({ allow: false, why: 'reason_unscoped' });
        expect(decidePoolRetire({ reason: 'Permanent error during buffer enrollment', poolSession: POOL, evidence: { failedSession: USERS } }))
            .toEqual({ allow: false, why: 'reason_unscoped' });
        expect(decidePoolRetire({ reason: 'User deleted', poolSession: POOL, evidence: { operator: true } }).allow).toBe(true);
        expect(decidePoolRetire({ reason: 'foreign_2fa: x', poolSession: POOL, evidence: { accountWide: true } }).allow).toBe(true);
        expect(decidePoolRetire({ reason: 'x failed', poolSession: POOL, evidence: { failedSession: POOL } }).allow).toBe(true);
        expect(decidePoolRetire({ reason: 'USER_DEACTIVATED_BAN', poolSession: POOL }).allow).toBe(true);
        // accountWide never overrides a session-scoped token.
        expect(decidePoolRetire({ reason: 'AUTH_KEY_UNREGISTERED', poolSession: POOL, evidence: { accountWide: true, failedSession: USERS } }).allow).toBe(false);
    });

    it('markAsInactive refuses a token-free reason', async () => {
        const { db } = makeDb();
        const svc = new HoleService({ db }, { mobile: M, status: 'active', session: POOL });
        jest.spyOn(connectionManager, 'lastSessionUsed').mockReturnValue({ session: USERS, at: Date.now() });
        await svc.markAsInactive(M, 'Permanent error during buffer enrollment');
        expect(statusWrites(svc)).toEqual([]);
    });
});

describe('7. health check takes a cms lease around the pool-key connect', () => {
    it('acquire before getClient, release after unregister', async () => {
        const { db, leases } = makeDb();
        const svc = new HoleService({ db }, { mobile: M, status: 'active', session: POOL, inUse: false });
        const order: string[] = [];
        leases.findOneAndUpdate.mockImplementation(async () => { order.push('acquire'); return { _id: M, holder: null, fence: 0 }; });
        leases.updateOne.mockImplementation(async (_f: unknown, u: any) => { if (Array.isArray(u) && u[0].$set.holder === null) order.push('release'); return { matchedCount: 1 }; });
        jest.spyOn(connectionManager, 'getClient').mockImplementation(async () => { order.push('connect'); throw new Error('Connection timed out'); });
        jest.spyOn(connectionManager, 'unregisterClient').mockImplementation(async () => { order.push('unregister'); });
        await (svc as any).runHealthCheck(M);
        expect(order).toEqual(['acquire', 'connect', 'unregister', 'release']);
    });

    it('lease held: skip, no connect', async () => {
        const { db } = makeDb({ leaseFree: false });
        const svc = new HoleService({ db }, { mobile: M, status: 'active', session: POOL, inUse: false });
        const getClient = jest.spyOn(connectionManager, 'getClient');
        const out = await (svc as any).runHealthCheck(M);
        expect(out).toEqual(expect.objectContaining({ performed: false, reason: 'busy:cms_lease_held' }));
        expect(getClient).not.toHaveBeenCalled();
        await flush();
    });
});

// 2026-11-30 live: 23 reactivated buffers had a live pool key and only expired users rows, so no backup and 0 swap stock.
// Never copy the pool key into users.session: log in a NEW key on the live pool client and revive the expired row.
describe('5b. every users row expired: a fresh backup from the live pool key', () => {
    const EXPIRED = { mobile: M, session: 'dead-backup-X', tgId: '77', expired: true, twoFA: true };

    it('heal: live pool key, only expired rows -> fresh key on the pool client, row revived, never the pool key', async () => {
        const { db } = makeDb();
        const svc = new HoleService(healModel(db, [{ mobile: M, session: POOL }]), { mobile: M, status: 'active', session: POOL });
        const active = fakeClient();
        jest.spyOn(svc as any, 'createVerifiedSessionClient').mockResolvedValue(active);
        svc.users.findByMobileAnyStatus.mockResolvedValue([EXPIRED]);
        const fromClient = jest.spyOn(svc as any, 'createSessionFromClient').mockResolvedValue('fresh-backup-C');
        const res = await svc.healDeadSessions();
        expect(fromClient).toHaveBeenCalledWith(M, active);
        expect(svc.users.replaceSessionOfRow).toHaveBeenCalledWith(M, 'dead-backup-X', 'fresh-backup-C', '77', { revive: true });
        expect(svc.users.replaceSessionOfRow.mock.calls.every((c: any[]) => c[2] !== POOL)).toBe(true);
        expect(res).toEqual(expect.objectContaining({ healthy: 1, backupsRepaired: 1, deactivated: 0 }));
        expect(svc.tg.createNewSession).not.toHaveBeenCalled();
    });

    it('heal: a live users row exists -> no new login', async () => {
        const { db } = makeDb();
        const svc = new HoleService(healModel(db, [{ mobile: M, session: POOL }]), { mobile: M, status: 'active', session: POOL });
        jest.spyOn(svc as any, 'createVerifiedSessionClient').mockResolvedValue(fakeClient());
        svc.users.findByMobileAnyStatus.mockResolvedValue([EXPIRED, { mobile: M, session: USERS, tgId: '77' }]);
        const fromClient = jest.spyOn(svc as any, 'createSessionFromClient');
        const res = await svc.healDeadSessions();
        expect(fromClient).not.toHaveBeenCalled();
        expect(svc.users.replaceSessionOfRow).not.toHaveBeenCalled();
        expect(res.backupsRepaired).toBe(0);
    });

    it('heal: no users row at all -> nothing invented, reported', async () => {
        const { db } = makeDb();
        const svc = new HoleService(healModel(db, [{ mobile: M, session: POOL }]), { mobile: M, status: 'active', session: POOL });
        jest.spyOn(svc as any, 'createVerifiedSessionClient').mockResolvedValue(fakeClient());
        svc.users.findByMobileAnyStatus.mockResolvedValue([]);
        const fromClient = jest.spyOn(svc as any, 'createSessionFromClient');
        const res = await svc.healDeadSessions();
        expect(fromClient).not.toHaveBeenCalled();
        expect(svc.users.replaceSessionOfRow).not.toHaveBeenCalled();
        expect(res.errors).toEqual([expect.objectContaining({ mobile: M, error: 'no_users_row', action: 'backup not repaired' })]);
    });

    it('rotation: only expired rows -> fresh key on the pool client, row revived, rotation completes', async () => {
        const { db } = makeDb();
        const model = { db, findOne: jest.fn(() => ({ lean: () => ({ exec: async () => ({ session: POOL }) }) })) };
        const svc = new HoleService(model, { mobile: M, status: 'active', inUse: false, session: POOL, warmupPhase: WarmupPhase.READY, channels: 300 });
        jest.spyOn(svc as any, 'getMissingReadyRotationPrerequisites').mockReturnValue([]);
        jest.spyOn(svc as any, 'safeUnregisterClient').mockResolvedValue(undefined);
        jest.spyOn(svc as any, 'verifySessionAuthorizations').mockResolvedValue(undefined);
        const active = fakeClient();
        const verify = jest.spyOn(svc as any, 'createVerifiedSessionClient').mockResolvedValue(active);
        svc.users.search.mockResolvedValue([]);
        svc.users.findByMobileAnyStatus.mockResolvedValue([EXPIRED]);
        const fromClient = jest.spyOn(svc as any, 'createSessionFromClient').mockResolvedValue('fresh-backup-C');
        await expect(svc.rotateSession(M)).resolves.toBe(true);
        expect(fromClient).toHaveBeenCalledWith(M, active);
        expect(verify).not.toHaveBeenCalledWith(M, 'dead-backup-X');
        expect(svc.users.replaceSessionOfRow).toHaveBeenCalledWith(M, 'dead-backup-X', 'fresh-backup-C', '77', { revive: true });
    });

    it('swap backup lookup: only expired rows -> no backup (null), nothing connected', async () => {
        const { db } = makeDb();
        const svc = new HoleService({ db }, { mobile: M, status: 'active', session: POOL });
        svc.users.findByMobileAnyStatus.mockResolvedValue([EXPIRED]);
        const create = jest.spyOn(svc as any, 'createDistinctSessionString');
        await expect(svc.getOrEnsureDistinctUsersBackupSession(M, POOL)).resolves.toBeNull();
        expect(create).not.toHaveBeenCalled();
    });

    it('swap backup lookup: a live row behind a newer expired one is the backup', async () => {
        const { db } = makeDb();
        const svc = new HoleService({ db }, { mobile: M, status: 'active', session: POOL });
        svc.users.findByMobileAnyStatus.mockResolvedValue([EXPIRED, { mobile: M, session: USERS, tgId: '77' }]);
        await expect(svc.getOrEnsureDistinctUsersBackupSession(M, POOL)).resolves.toEqual(expect.objectContaining({ session: USERS }));
    });
});

// Owner 2026-11-30: "it must ensure working backup session, also it must not be dependency though!"
describe('8. backup is kept alive and recreated, never a dependency', () => {
    const LIVE_BACKUP = { mobile: M, session: USERS, tgId: '77' };
    const deadClient = () => {
        const fail = jest.fn(async () => { throw rpc('AUTH_KEY_UNREGISTERED'); });
        return { updatePrivacyforDeletedAccount: fail, getMe: fail, client: { invoke: fail, getMe: fail } };
    };

    function svcWith(users: unknown[]) {
        const { db } = makeDb();
        const svc = new HoleService({ db }, { mobile: M, status: 'active', session: POOL });
        svc.users.findByMobileAnyStatus.mockResolvedValue(users);
        return svc;
    }

    it('M5: inside a periodic health-check run at most 5 new backup logins; the 6th is deferred', async () => {
        const svc = svcWith([{ mobile: M, session: 'dead-backup-X', tgId: '77', expired: true }]);
        const login = jest.spyOn(svc as any, 'createDistinctSessionString').mockResolvedValue('fresh-Z');
        (svc as any).usersService.replaceSessionOfRow = jest.fn(async () => true);
        const budget = { left: 5 };
        const results: string[] = [];
        for (let i = 0; i < 6; i++) results.push(await svc.repairExpiredBackup(M, POOL, fakeClient() as any, { budget }));
        expect(login).toHaveBeenCalledTimes(5);
        expect(results.slice(-1)).toEqual(['deferred']);
    });

    it('M5: runPeriodicHealthChecks gives each run its own budget of 5, passed to every check of that run', async () => {
        const svc = svcWith([]);
        const seen: Array<{ left: number } | undefined> = [];
        jest.spyOn(svc as any, 'selectReconnectCandidates').mockResolvedValue({ population: 2, due: [{ mobile: M }, { mobile: `${M}9` }] });
        jest.spyOn(svc as any, 'reconnectQuotaFor').mockReturnValue(2);
        jest.spyOn(svc as any, 'getReconnectBusyMobiles').mockReturnValue(new Set());
        jest.spyOn(svc as any, 'isReconnectStillDue').mockResolvedValue(true);
        jest.spyOn(svc as any, 'runHealthCheck').mockImplementation(async (_m: unknown, opts: any) => {
            seen.push(opts?.backupBudget);
            opts.backupBudget.left--; // one backup login used
            return { passed: true, performed: true, reason: 'ok' };
        });
        await (svc as any).runPeriodicHealthChecks();
        await (svc as any).runPeriodicHealthChecks();
        // Run 1: one budget object shared by its two checks (5 -> 3). Run 2: a fresh object, untouched by run 1.
        expect(seen[0]).toBe(seen[1]);
        expect(seen[2]).toBe(seen[3]);
        expect(seen[0]).not.toBe(seen[2]);
        expect(seen.map((b) => b?.left)).toEqual([3, 3, 3, 3]);
        expect((svc as any).healthCheckBackupBudget).toBeUndefined();
    });

    it('M5: a newer overlapping run never resets the older run\'s budget', async () => {
        const svc = svcWith([]);
        const budgets: Array<{ left: number }> = [];
        let release!: () => void;
        jest.spyOn(svc as any, 'selectReconnectCandidates').mockResolvedValue({ population: 1, due: [{ mobile: M }] });
        jest.spyOn(svc as any, 'reconnectQuotaFor').mockReturnValue(1);
        jest.spyOn(svc as any, 'getReconnectBusyMobiles').mockReturnValue(new Set());
        jest.spyOn(svc as any, 'isReconnectStillDue').mockResolvedValue(true);
        jest.spyOn(svc as any, 'runHealthCheck').mockImplementation(async (_m: unknown, opts: any) => {
            budgets.push(opts.backupBudget);
            if (budgets.length === 1) {
                opts.backupBudget.left = 0; // run 1 spent its budget
                await new Promise<void>((resolve) => { release = resolve; });
            }
            return { passed: true, performed: true, reason: 'ok' };
        });
        const first = (svc as any).runPeriodicHealthChecks();
        while (budgets.length === 0) await new Promise((r) => setImmediate(r));
        const second = (svc as any).runPeriodicHealthChecks();
        release();
        await first;
        await second;
        expect(budgets).toHaveLength(2);
        expect(budgets[0].left).toBe(0);
        expect(budgets[1]).not.toBe(budgets[0]);
        expect(budgets[1].left).toBe(5);
    });

    it('pool check: no live backup -> a fresh one on the open pool client; the backup key is never connected', async () => {
        const svc = svcWith([{ mobile: M, session: 'dead-backup-X', tgId: '77', expired: true }]);
        const verify = jest.spyOn(svc as any, 'createVerifiedSessionClient');
        const repair = jest.spyOn(svc, 'repairExpiredBackup').mockResolvedValue('repaired');
        const poolClient = fakeClient();
        await (svc as any).ensureBackupOnPoolClient(M, POOL, poolClient);
        expect(repair).toHaveBeenCalledWith(M, POOL, poolClient, {}); // outside a periodic run: no M5 budget
        expect(verify).not.toHaveBeenCalled();
        expect(statusWrites(svc)).toHaveLength(0);
    });

    it('recreation fails -> the pool check resolves, the account keeps working', async () => {
        const svc = svcWith([]);
        jest.spyOn(svc, 'repairExpiredBackup').mockRejectedValue(new Error('PHONE_CODE_EXPIRED'));
        await expect((svc as any).ensureBackupOnPoolClient(M, POOL, fakeClient())).resolves.toBeUndefined();
        expect(statusWrites(svc)).toHaveLength(0);
        expect(svc.users.expireAccount).not.toHaveBeenCalled();
    });

    it('rotation: a fresh login on the pool client fails -> tagged as a new login, never the pool or backup key', async () => {
        const { db } = makeDb();
        const doc = { mobile: M, status: 'active', inUse: false, session: POOL, warmupPhase: WarmupPhase.READY, channels: 300 };
        const model = { db, findOne: jest.fn(() => ({ lean: () => ({ exec: async () => ({ session: POOL }) }) })) };
        const svc = new HoleService(model, doc);
        jest.spyOn(svc as any, 'getMissingReadyRotationPrerequisites').mockReturnValue([]);
        jest.spyOn(svc as any, 'safeUnregisterClient').mockResolvedValue(undefined);
        jest.spyOn(svc as any, 'verifySessionAuthorizations').mockResolvedValue(undefined);
        jest.spyOn(svc as any, 'createVerifiedSessionClient').mockImplementation(async (_m: any, s: any) => {
            if (s === POOL) return fakeClient();
            throw rpc('AUTH_KEY_UNREGISTERED');
        });
        jest.spyOn(svc as any, 'createSessionFromClient').mockRejectedValue(rpc('AUTH_KEY_UNREGISTERED'));
        const err = await svc.rotateSession(M).then(() => null, (e) => e);
        expect(err).toBeTruthy();
        expect(failedSessionOf(err)).toBe(NEW_LOGIN_SESSION);
        expect(decidePoolRetire({ reason: 'AUTH_KEY_UNREGISTERED', poolSession: POOL, evidence: { failedSession: NEW_LOGIN_SESSION } }).allow).toBe(false);
    });

    it('warmup step dies on the backup -> no retire, that doc expires, a fresh backup is made from the pool key', async () => {
        jest.useFakeTimers();
        try {
            const svc = svcWith([LIVE_BACKUP]);
            svc.poolDoc.inUse = false;
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue(deadClient() as any);
            jest.spyOn(connectionManager, 'lastSessionUsed').mockReturnValue({ session: USERS, at: Date.now() });
            jest.spyOn(svc as any, 'safeUnregisterClient').mockResolvedValue(undefined);
            const recreate = jest.spyOn(svc, 'repairBackupForMobile').mockResolvedValue({ mobile: M, result: 'repaired' });
            await expect((svc as any).updatePrivacySettings({ mobile: M }, {}, 0)).resolves.toBe(0);
            expect(statusWrites(svc).filter(([, d]) => d.status === 'inactive')).toHaveLength(0);
            expect(svc.users.expireAccount).toHaveBeenCalled();
            expect(recreate).not.toHaveBeenCalled();
            jest.advanceTimersByTime(30_000);
            expect(recreate).toHaveBeenCalledWith(M);
        } finally {
            jest.useRealTimers();
        }
    });

    it('warmup step dies on the POOL key -> retired as before, no backup recreation', async () => {
        jest.useFakeTimers();
        try {
            const svc = svcWith([LIVE_BACKUP]);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue(deadClient() as any);
            jest.spyOn(connectionManager, 'lastSessionUsed').mockReturnValue({ session: POOL, at: Date.now() });
            jest.spyOn(svc as any, 'safeUnregisterClient').mockResolvedValue(undefined);
            const recreate = jest.spyOn(svc, 'repairBackupForMobile');
            await (svc as any).updatePrivacySettings({ mobile: M }, {}, 0);
            jest.advanceTimersByTime(30_000);
            expect(recreate).not.toHaveBeenCalled();
        } finally {
            jest.useRealTimers();
        }
    });
});

// HIGH-1 hotfix 2026-11-30: users.session === pool.session. Rotation left `source` null, so the backup login ran
// telegramService.createNewSession -> connectionManager.getClient on the POOL key while the pool client was open:
// AUTH_KEY_DUPLICATED, tagged with the pool key, and the guard retired a live account.
describe('HIGH-1: rotation always logs the new backup in on the open pool client', () => {
    function rotationOn(usersRow: { session: string | null; expired?: boolean }) {
        const { db } = makeDb();
        const doc = { mobile: M, status: 'active', inUse: false, session: POOL, warmupPhase: WarmupPhase.READY, channels: 300 };
        const model = { db, findOne: jest.fn(() => ({ lean: () => ({ exec: async () => ({ session: POOL }) }) })) };
        const svc = new HoleService(model, doc);
        svc.users.search.mockResolvedValue([{ mobile: M, tgId: '77', ...usersRow }]);
        jest.spyOn(svc as any, 'getMissingReadyRotationPrerequisites').mockReturnValue([]);
        jest.spyOn(svc as any, 'safeUnregisterClient').mockResolvedValue(undefined);
        jest.spyOn(svc as any, 'verifySessionAuthorizations').mockResolvedValue(undefined);
        jest.spyOn(svc as any, 'verifyRotationPersistence').mockResolvedValue(true);
        const active = fakeClient();
        const verify = jest.spyOn(svc as any, 'createVerifiedSessionClient').mockImplementation(async (_m: any, s: any) => {
            if (s === POOL) return active;
            throw new Error('unexpected connect');
        });
        const getClient = jest.spyOn(connectionManager, 'getClient').mockRejectedValue(rpc('AUTH_KEY_DUPLICATED'));
        return { svc, active, verify, getClient };
    }

    it.each([['users.session === pool key', POOL], ['no users session', null]])('%s: code read on the pool client, no second connect', async (_l, session) => {
        const { svc, active, verify, getClient } = rotationOn({ session });
        const fromClient = jest.spyOn(svc as any, 'createSessionFromClient').mockResolvedValue('fresh-backup-C');
        await expect(svc.rotateSession(M)).resolves.toBe(true);
        expect(fromClient).toHaveBeenCalledWith(M, active);
        expect(svc.tg.createNewSession).not.toHaveBeenCalled();
        expect(getClient).not.toHaveBeenCalled();
        // The pool key was connected once (the active client); nothing else.
        expect(verify).toHaveBeenCalledTimes(1);
        expect(svc.users.replaceSessionOfRow).toHaveBeenCalledWith(M, session, 'fresh-backup-C', '77');
    });

    it('a failed backup login never names the pool key (no retire)', async () => {
        const { svc } = rotationOn({ session: POOL });
        jest.spyOn(svc as any, 'createSessionFromClient').mockRejectedValue(rpc('AUTH_KEY_DUPLICATED'));
        const err = await svc.rotateSession(M).then(() => null, (e) => e);
        expect(err).toBeTruthy();
        expect(failedSessionOf(err)).toBe(NEW_LOGIN_SESSION);
        expect(svc.tg.createNewSession).not.toHaveBeenCalled();
        expect(statusWrites(svc).filter(([, d]) => d.status === 'inactive')).toHaveLength(0);
    });
});

// MEDIUM-4 (2026-11-30): pool-return (assertDistinctUserBackupSession) backfilled users.session with the POOL key and
// connected it with no lease. Owner rule: never copy the pool key into users.session; the backup is a fresh key from
// the pool client, connected only under the CMS lease.
describe('MEDIUM-4: getOrEnsureDistinctUsersBackupSession makes a fresh key under the lease', () => {
    function setup(rows: any[], opts: { leaseFree?: boolean } = {}) {
        const { db, leases } = makeDb({ leaseFree: opts.leaseFree });
        const model = { db, findOne: jest.fn(() => ({ lean: () => ({ exec: async () => ({ session: POOL, tgId: 77 }) }) })) };
        const svc = new HoleService(model, { mobile: M, status: 'active', session: POOL });
        svc.users.findByMobileAnyStatus.mockResolvedValue(rows);
        (svc.users as any).backfillFromPool = jest.fn(async (u: any) => ({ mobile: M, tgId: '77', session: u.session }));
        const pool = fakeClient();
        const verify = jest.spyOn(svc as any, 'createVerifiedSessionClient').mockResolvedValue(pool);
        const fromClient = jest.spyOn(svc as any, 'createSessionFromClient').mockResolvedValue('fresh-backup-C');
        const released = () => leases.updateOne.mock.calls.some(([, u]: any[]) => Array.isArray(u) && u[0].$set.holder === null);
        return { svc, leases, pool, verify, fromClient, released };
    }

    it('users row holds the pool key: fresh key on the pool client, written over that row, lease released', async () => {
        const { svc, leases, pool, verify, fromClient, released } = setup([{ mobile: M, tgId: '77', session: POOL }]);
        const got = await svc.getOrEnsureDistinctUsersBackupSession(M, POOL);
        expect(got?.session).toBe('fresh-backup-C');
        expect(leases.findOneAndUpdate).toHaveBeenCalledTimes(1);
        expect(verify).toHaveBeenCalledWith(M, POOL, expect.objectContaining({ lease: expect.anything() }));
        expect(fromClient).toHaveBeenCalledWith(M, pool);
        expect(svc.tg.createNewSession).not.toHaveBeenCalled();
        expect(svc.users.replaceSessionOfRow).toHaveBeenCalledWith(M, POOL, 'fresh-backup-C', '77');
        expect(pool.destroy).toHaveBeenCalled();
        expect(released()).toBe(true);
    });

    it('orphan pool record: backfilled with the FRESH key, never the pool key', async () => {
        const { svc } = setup([]);
        const got = await svc.getOrEnsureDistinctUsersBackupSession(M, POOL);
        expect(got?.session).toBe('fresh-backup-C');
        const backfill = (svc.users as any).backfillFromPool as jest.Mock;
        expect(backfill).toHaveBeenCalledTimes(1);
        expect(backfill.mock.calls[0][0].session).toBe('fresh-backup-C');
        expect(svc.tg.createNewSession).not.toHaveBeenCalled();
    });

    it('orphan backfill raced by another writer: the existing row gets the fresh key; never reported unstored', async () => {
        const { svc } = setup([]);
        (svc.users as any).backfillFromPool = jest.fn(async () => ({ mobile: M, tgId: '77', session: POOL }));
        const got = await svc.getOrEnsureDistinctUsersBackupSession(M, POOL);
        expect(svc.users.replaceSessionOfRow).toHaveBeenCalledWith(M, POOL, 'fresh-backup-C', '77');
        expect(got?.session).toBe('fresh-backup-C');
        svc.users.replaceSessionOfRow.mockResolvedValueOnce(false);
        await expect(svc.getOrEnsureDistinctUsersBackupSession(M, POOL)).resolves.toBeNull();
    });

    it('lease held: nothing connected, nothing written', async () => {
        const { svc, verify } = setup([], { leaseFree: false });
        await expect(svc.getOrEnsureDistinctUsersBackupSession(M, POOL)).resolves.toBeNull();
        expect(verify).not.toHaveBeenCalled();
        expect((svc.users as any).backfillFromPool).not.toHaveBeenCalled();
        expect(svc.users.replaceSessionOfRow).not.toHaveBeenCalled();
    });

    it('a live distinct backup: returned as is, no connect, no lease', async () => {
        const { svc, leases, verify } = setup([{ mobile: M, tgId: '77', session: USERS }]);
        await expect(svc.getOrEnsureDistinctUsersBackupSession(M, POOL)).resolves.toMatchObject({ session: USERS });
        expect(verify).not.toHaveBeenCalled();
        expect(leases.findOneAndUpdate).not.toHaveBeenCalled();
    });
});

// 2026-12-26: a live-marked backup that Telegram already removed was kept as "none_needed" for ever. The pool client's
// login list (account.GetAuthorizations, no extra connect) shows it is gone: expire that row, log in a fresh one.
describe('dead backup found in the pool login list', () => {
    const LIVE_BACKUP = { mobile: M, session: USERS, tgId: '77' };
    const onlyPool = { authorizations: [{ current: true, hash: 0 }] };
    const poolClient = (reply: unknown) => ({
        invoke: jest.fn(async () => { if (reply instanceof Error) throw reply; return reply; }),
        destroy: jest.fn(async () => undefined),
    });

    function setup(rows: unknown[] = [LIVE_BACKUP], expireResult = 1) {
        const { db } = makeDb();
        const svc = new HoleService({ db }, { mobile: M, status: 'active', session: POOL });
        svc.users.findByMobileAnyStatus.mockResolvedValue(rows);
        const expireRow = jest.fn(async () => expireResult);
        (svc.users as any).expireSessionRow = expireRow;
        const login = jest.spyOn(svc as any, 'createDistinctSessionString').mockResolvedValue('fresh-Z');
        return { svc, expireRow, login };
    }

    it('only the pool login listed: the dead row is expired, a fresh login revives it; pool doc never written', async () => {
        const { svc, expireRow, login } = setup();
        const client = poolClient(onlyPool);
        await expect(svc.repairExpiredBackup(M, POOL, client as any)).resolves.toBe('repaired');
        expect(client.invoke).toHaveBeenCalledTimes(1);
        expect(expireRow).toHaveBeenCalledWith(M, USERS, expect.stringContaining('Backup login missing'));
        expect(login).toHaveBeenCalledWith(M, [POOL, USERS], 2, 'heal_backup', client, undefined);
        expect(svc.users.replaceSessionOfRow).toHaveBeenCalledWith(M, USERS, 'fresh-Z', '77', { revive: true });
        expect(svc.users.expireAccount).not.toHaveBeenCalled();
        expect(svc.updateMock).not.toHaveBeenCalled();
    });

    it.each([
        ['another login listed', { authorizations: [{ current: true }, { current: false }] }],
        ['the call fails', rpc('AUTH_KEY_UNREGISTERED')],
        ['an empty list', { authorizations: [] }],
        ['an odd reply', { className: 'account.GetAuthorizationsResult' }],
        ['one login, not current', { authorizations: [{ current: false }] }],
    ])('%s: none_needed, nothing expired, no login', async (_name, reply) => {
        const { svc, expireRow, login } = setup();
        await expect(svc.repairExpiredBackup(M, POOL, poolClient(reply) as any)).resolves.toBe('none_needed');
        expect(expireRow).not.toHaveBeenCalled();
        expect(login).not.toHaveBeenCalled();
        expect(svc.users.replaceSessionOfRow).not.toHaveBeenCalled();
    });

    it('no reply within 10 s: none_needed, nothing expired, no login (a swap waits on this read)', async () => {
        jest.useFakeTimers();
        try {
            const { svc, expireRow, login } = setup();
            const client = { invoke: jest.fn(() => new Promise(() => undefined)), destroy: jest.fn() };
            const result = svc.repairExpiredBackup(M, POOL, client as any);
            await jest.advanceTimersByTimeAsync(10_000);
            await expect(result).resolves.toBe('none_needed');
            expect(expireRow).not.toHaveBeenCalled();
            expect(login).not.toHaveBeenCalled();
        } finally {
            jest.useRealTimers();
        }
    });

    it('no budget left: nothing expired, no login', async () => {
        const { svc, expireRow, login } = setup();
        const budget = { left: 0 };
        await expect(svc.repairExpiredBackup(M, POOL, poolClient(onlyPool) as any, { budget })).resolves.toBe('deferred');
        expect(expireRow).not.toHaveBeenCalled();
        expect(login).not.toHaveBeenCalled();
        expect(budget.left).toBe(0);
    });

    it('a dead backup uses one unit of budget', async () => {
        const { svc } = setup();
        const budget = { left: 2 };
        await expect(svc.repairExpiredBackup(M, POOL, poolClient(onlyPool) as any, { budget })).resolves.toBe('repaired');
        expect(budget.left).toBe(1);
    });

    it('the row changed meanwhile (conditional expire hits 0): no login', async () => {
        const { svc, login } = setup([LIVE_BACKUP], 0);
        await expect(svc.repairExpiredBackup(M, POOL, poolClient(onlyPool) as any)).resolves.toBe('write_failed');
        expect(login).not.toHaveBeenCalled();
        expect(svc.users.replaceSessionOfRow).not.toHaveBeenCalled();
    });

    it('no live distinct row: the login list is not read (existing path)', async () => {
        const { svc, login } = setup([{ mobile: M, session: 'dead-backup-X', tgId: '77', expired: true }]);
        const client = poolClient(onlyPool);
        await expect(svc.repairExpiredBackup(M, POOL, client as any)).resolves.toBe('repaired');
        expect(client.invoke).not.toHaveBeenCalled();
        expect(login).toHaveBeenCalledTimes(1);
    });

    it('repairBackupForMobile: an inUse main is skipped, nothing connected', async () => {
        const { db } = makeDb();
        const svc = new HoleService({ db }, { mobile: M, status: 'active', session: POOL, inUse: true });
        const verify = jest.spyOn(svc as any, 'createVerifiedSessionClient');
        await expect(svc.repairBackupForMobile(M)).resolves.toMatchObject({ result: 'skipped', detail: 'not an active, idle pool row' });
        expect(verify).not.toHaveBeenCalled();
    });
});
