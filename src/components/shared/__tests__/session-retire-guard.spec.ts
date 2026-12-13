// Retire guard (2026-11-30): a dead users session must never retire a pool account that runs on another key.
// Measured: 55 live accounts retired since 11-20 by the health check testing users.session; 6 sent 807 promotions
// after the mark. These tests fail on the old code (users-session failure retired the pool doc and wrote `retired`).
jest.mock('telegram/Helpers', () => ({ ...jest.requireActual('telegram/Helpers'), sleep: jest.fn(async () => undefined) }));
jest.mock('../../../utils/fetchWithTimeout', () => ({ fetchWithTimeout: jest.fn(async () => ({ ok: true })) }));
jest.mock('../../../utils/logbots', () => ({ notifbot: jest.fn(() => 'https://example.test/mock-bot') }));

import { BaseClientDocument, BaseClientService, ClientConfig } from '../base-client.service';
import { connectionManager } from '../../Telegram/utils/connection-manager';
import { decidePoolRetire, isSessionScopedReason, retireEvidenceFor, sameSessionKey } from '../session-retire-guard';
import { UsersService } from '../../users/users.service';

const POOL = 'pool-session-A';
const USERS = 'users-session-B';
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** accountLeases / parkedControl / parkedAccounts / accountRoleEvents behind model.db. */
function makeDb(opts: { lease?: unknown } = {}) {
    const insertOne = jest.fn(async () => ({ acknowledged: true }));
    const leaseFind = jest.fn(async () => opts.lease ?? null);
    const db = {
        collection: jest.fn((name: string) => {
            if (name === 'accountRoleEvents') return { insertOne };
            if (name === 'accountLeases') return { findOne: leaseFind };
            return { findOne: jest.fn(async () => null) }; // parkedControl (disabled), parkedAccounts
        }),
    };
    return { db, insertOne, leaseFind };
}

class GuardTestService extends BaseClientService<BaseClientDocument> {
    public readonly updateMock = jest.fn(async (mobile: string, dto: any) => ({ mobile, clientId: 'c1', ...dto }));
    public readonly usersMock: { expireAccount: jest.Mock; findByMobileAnyStatus: jest.Mock };
    constructor(private readonly mockModel: any, public poolDoc: any, private readonly kind: 'buffer' | 'promote' = 'buffer') {
        const usersMock = { expireAccount: jest.fn(async () => undefined), findByMobileAnyStatus: jest.fn(async () => []) };
        super({} as any, usersMock as any, {} as any, {} as any, {} as any, {} as any,
            { sendMessageByCategory: jest.fn(async () => undefined) } as any, 'GuardTestService');
        this.usersMock = usersMock;
    }
    protected otherPoolModel(): any { return null; }
    get model(): any { return this.mockModel; }
    get clientType(): 'buffer' | 'promote' { return this.kind; }
    get config(): ClientConfig { return {} as ClientConfig; }
    async updateUsername(): Promise<number> { return 0; }
    async findOne(): Promise<any> { return this.poolDoc; }
    async update(mobile: string, dto: any, opts?: { onBeforeStatus?: (s: string | null) => void }): Promise<any> {
        const after = await this.updateMock(mobile, dto);
        opts?.onBeforeStatus?.(this.poolDoc?.status ?? null);
        return after;
    }
    pub = {
        deactivateClient: (m: string, r: string, o?: any) => (this as any).deactivateClient(m, r, o),
        performHealthCheck: (m: string) => (this as any).performHealthCheck(m, 0, Date.now()),
    };
}

const statusWrites = (svc: GuardTestService) => svc.updateMock.mock.calls.filter(([, dto]) => 'status' in dto);
const retiredEvents = (insertOne: jest.Mock) => insertOne.mock.calls.map((c) => c[0]).filter((d: any) => d.event === 'retired');

// The CMS accountLeases lease (2026-11-30) is covered in retire-guard-holes / cms-pool-lease specs; free here.
beforeEach(() => {
    jest.spyOn(BaseClientService.prototype as any, 'acquirePoolLease')
        .mockResolvedValue({ ok: true, lease: { mobile: '', fence: 1, lost: false, onLost: () => undefined, release: async () => undefined } });
});
afterEach(() => jest.restoreAllMocks());

describe('guard rule', () => {
    it('session-scoped vs account-wide reasons', () => {
        expect(isSessionScopedReason('[DEAD] Health check failed: AUTH_KEY_UNREGISTERED')).toBe(true);
        expect(isSessionScopedReason('SESSION_REVOKED')).toBe(true);
        expect(isSessionScopedReason('USER_DEACTIVATED_BAN')).toBe(false);
        expect(isSessionScopedReason('AUTH_KEY_UNREGISTERED then USER_DEACTIVATED')).toBe(false);
        expect(isSessionScopedReason('foreign_2fa: not ours')).toBe(false);
    });
    it('decides on the failed session', () => {
        const r = 'AUTH_KEY_UNREGISTERED';
        expect(decidePoolRetire({ reason: r, poolSession: POOL, evidence: { failedSession: USERS } })).toEqual({ allow: false, why: 'failed_session_not_pool' });
        expect(decidePoolRetire({ reason: r, poolSession: POOL, evidence: { failedSession: POOL } })).toEqual({ allow: true, why: 'pool_session_failed' });
        expect(decidePoolRetire({ reason: r, poolSession: POOL })).toEqual({ allow: false, why: 'failed_session_unknown' });
        expect(decidePoolRetire({ reason: r, poolSession: POOL, evidence: { operator: true } }).allow).toBe(true);
        expect(decidePoolRetire({ reason: 'USER_DEACTIVATED_BAN', poolSession: POOL, evidence: { failedSession: USERS } }).allow).toBe(true);
        expect(sameSessionKey(' x ', 'x')).toBe(true);
    });
    it('sameSessionKey compares the auth key, not the DC or address string (yal-a0 P2)', () => {
        const enc = (dc: number, addr: string, key: Buffer) => {
            const a = Buffer.from(addr);
            const len = Buffer.alloc(2); len.writeInt16BE(a.length, 0);
            const port = Buffer.alloc(2); port.writeInt16BE(443, 0);
            return '1' + Buffer.concat([Buffer.from([dc]), len, a, port, key]).toString('base64');
        };
        const k1 = Buffer.alloc(256, 7);
        const k2 = Buffer.alloc(256, 9);
        // Same key, different DC and address: one authorization.
        expect(sameSessionKey(enc(2, '149.154.167.51', k1), enc(4, '149.154.167.91', k1))).toBe(true);
        expect(sameSessionKey(enc(2, '149.154.167.51', k1), enc(2, '[2001:67c:4e8:f002::a]', k1))).toBe(true);
        // Different key, same address: two authorizations.
        expect(sameSessionKey(enc(2, '149.154.167.51', k1), enc(2, '149.154.167.51', k2))).toBe(false);
    });
    it('evidence falls back to the last default connect', () => {
        jest.spyOn(connectionManager, 'lastSessionUsed').mockReturnValue({ session: USERS, at: Date.now() });
        expect(retireEvidenceFor('919000000001')).toEqual({ failedSession: USERS });
        expect(retireEvidenceFor('919000000001', { failedSession: POOL })).toEqual({ failedSession: POOL });
    });
});

describe('(i) users session dead, pool session different', () => {
    it.each(['buffer', 'promote'] as const)('%s: deactivateClient permanent writes no status, no retired event; only the users doc expires', async (kind) => {
        const { db, insertOne } = makeDb();
        const svc = new GuardTestService({ db }, { mobile: '919000000001', status: 'active', session: POOL, clientId: 'c1' }, kind);
        jest.spyOn(connectionManager, 'lastSessionUsed').mockReturnValue({ session: USERS, at: Date.now() });
        const ok = await svc.pub.deactivateClient('919000000001', '[DEAD] AUTH_KEY_UNREGISTERED', { permanent: true });
        await flush();
        expect(ok).toBe(false);
        expect(statusWrites(svc)).toEqual([]);
        expect(retiredEvents(insertOne)).toEqual([]);
        expect(svc.usersMock.expireAccount).toHaveBeenCalledWith('919000000001', '[DEAD] AUTH_KEY_UNREGISTERED', undefined, undefined);
    });

    it('markAsInactive (expireAccount cascade) refuses with users-session evidence', async () => {
        const { db, insertOne } = makeDb();
        const svc = new GuardTestService({ db }, { mobile: '919000000002', status: 'active', session: POOL });
        await svc.markAsInactive('919000000002', 'Permanent connection error: SESSION_REVOKED', undefined, { failedSession: USERS });
        await flush();
        expect(statusWrites(svc)).toEqual([]);
        expect(retiredEvents(insertOne)).toEqual([]);
    });

    it('unknown failed session: no pool write (fail closed)', async () => {
        const { db } = makeDb();
        const svc = new GuardTestService({ db }, { mobile: '919000000003', status: 'active', session: POOL });
        jest.spyOn(connectionManager, 'lastSessionUsed').mockReturnValue(null);
        expect(await svc.pub.deactivateClient('919000000003', 'SESSION_REVOKED', { permanent: true })).toBe(false);
        await svc.markAsInactive('919000000003', 'SESSION_REVOKED');
        expect(statusWrites(svc)).toEqual([]);
    });
});

describe('(ii) pool session dead', () => {
    it('deactivateClient with pool-session evidence retires as before', async () => {
        const { db, insertOne } = makeDb();
        const svc = new GuardTestService({ db }, { mobile: '919000000004', status: 'active', session: POOL });
        const ok = await svc.pub.deactivateClient('919000000004', 'AUTH_KEY_UNREGISTERED', { permanent: true, evidence: { failedSession: POOL } });
        await flush();
        expect(ok).toBe(true);
        expect(statusWrites(svc)[0][1]).toMatchObject({ status: 'inactive', message: expect.stringContaining('[DEAD]') });
        expect(retiredEvents(insertOne)).toHaveLength(1);
    });

    it('users session == pool session (never rotated) retires via the connection-manager evidence', async () => {
        const { db } = makeDb();
        const svc = new GuardTestService({ db }, { mobile: '919000000005', status: 'active', session: POOL });
        jest.spyOn(connectionManager, 'lastSessionUsed').mockReturnValue({ session: POOL, at: Date.now() });
        expect(await svc.pub.deactivateClient('919000000005', 'SESSION_REVOKED', { permanent: true })).toBe(true);
    });

    it('account-wide errors still retire on any session', async () => {
        const { db } = makeDb();
        const svc = new GuardTestService({ db }, { mobile: '919000000006', status: 'active', session: POOL });
        jest.spyOn(connectionManager, 'lastSessionUsed').mockReturnValue({ session: USERS, at: Date.now() });
        expect(await svc.pub.deactivateClient('919000000006', 'USER_DEACTIVATED_BAN', { permanent: true })).toBe(true);
    });

    it('health check connects with the pool session and a dead pool session retires', async () => {
        const { db, insertOne } = makeDb();
        const svc = new GuardTestService({ db }, { mobile: '919000000007', status: 'active', session: POOL, inUse: false });
        const getClient = jest.spyOn(connectionManager, 'getClient').mockRejectedValue(new Error('AUTH_KEY_UNREGISTERED'));
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const res = await svc.pub.performHealthCheck('919000000007');
        await flush();
        expect(getClient).toHaveBeenCalledWith('919000000007', expect.objectContaining({ session: POOL }));
        expect(res).toEqual({ passed: false, performed: true });
        expect(retiredEvents(insertOne)).toHaveLength(1);
    });
});

describe('(iv) in-use pool session is never connected by the health check', () => {
    it.each([
        ['live lease', { lease: { _id: '919000000008', holder: { kind: 'live' } } }, { inUse: false }],
        ['parked lease', { lease: { _id: '919000000008', holder: { kind: 'parked' } } }, { inUse: false }],
        ['inUse', {}, { inUse: true }],
    ])('%s: skip, no connect, no status write', async (_label, dbOpts, docExtra) => {
        const { db } = makeDb(dbOpts as any);
        const svc = new GuardTestService({ db }, { mobile: '919000000008', status: 'active', session: POOL, ...docExtra });
        const getClient = jest.spyOn(connectionManager, 'getClient');
        const unregister = jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const res = await svc.pub.performHealthCheck('919000000008');
        expect(res).toEqual({ passed: false, performed: false });
        expect(getClient).not.toHaveBeenCalled();
        expect(unregister).not.toHaveBeenCalled();
        expect(statusWrites(svc)).toEqual([]);
    });

    it('lease read error: fail closed, no connect', async () => {
        const db = { collection: jest.fn(() => ({ findOne: jest.fn(async () => { throw new Error('boom'); }) })) };
        const svc = new GuardTestService({ db }, { mobile: '919000000009', status: 'active', session: POOL });
        const getClient = jest.spyOn(connectionManager, 'getClient');
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        expect(await svc.pub.performHealthCheck('919000000009')).toEqual({ passed: false, performed: false });
        expect(getClient).not.toHaveBeenCalled();
    });
});

describe('(iii) expireAccount: the users side and the cascade', () => {
    function makeUsers(docs: Array<{ _id: string; session: string }>) {
        const updateMany = jest.fn(() => ({ exec: async () => ({}) }));
        const model = {
            updateMany,
            find: jest.fn(() => ({ select: () => ({ lean: () => ({ exec: async () => docs }) }) })),
        };
        const buffer = { markAsInactive: jest.fn(async () => null) };
        const promote = { markAsInactive: jest.fn(async () => null) };
        const svc = new UsersService(model as any, {} as any, {} as any, {} as any, buffer as any, promote as any);
        return { svc, updateMany, buffer, promote };
    }

    it('session-scoped: expires only the doc holding the failed session and passes the evidence to both pools', async () => {
        const { svc, updateMany, buffer, promote } = makeUsers([{ _id: 'a', session: USERS }, { _id: 'b', session: POOL }]);
        await svc.expireAccount('919000000010', 'Permanent connection error: AUTH_KEY_UNREGISTERED', undefined, { failedSession: USERS });
        expect(updateMany).toHaveBeenCalledTimes(1);
        expect(updateMany).toHaveBeenCalledWith(
            { _id: { $in: ['a'] }, expired: { $ne: true } },
            { $set: expect.objectContaining({ expired: true, expiredAt: expect.any(Date), expiredCategory: 'revoked', expiredReason: expect.stringContaining('AUTH_KEY_UNREGISTERED') }) },
        );
        expect(buffer.markAsInactive).toHaveBeenCalledWith('919000000010', expect.any(String), undefined, { failedSession: USERS });
        expect(promote.markAsInactive).toHaveBeenCalledWith('919000000010', expect.any(String), undefined, { failedSession: USERS });
    });

    it('session-scoped, unknown session: no users write', async () => {
        jest.spyOn(connectionManager, 'lastSessionUsed').mockReturnValue(null);
        const { svc, updateMany } = makeUsers([{ _id: 'a', session: USERS }]);
        await svc.expireAccount('919000000011', 'SESSION_REVOKED');
        expect(updateMany).not.toHaveBeenCalled();
    });

    it('account-wide: every doc, as before', async () => {
        const { svc, updateMany } = makeUsers([]);
        await svc.expireAccount('919000000012', 'USER_DEACTIVATED_BAN', undefined, { failedSession: USERS });
        expect(updateMany).toHaveBeenCalledWith(
            { mobile: '919000000012', expired: { $ne: true } },
            { $set: expect.objectContaining({ expired: true, expiredAt: expect.any(Date), expiredCategory: 'banned_or_deleted', expiredReason: 'USER_DEACTIVATED_BAN' }) },
        );
    });

    it('delete passes its reason through (account maintenance error text)', async () => {
        const { svc } = makeUsers([]);
        (svc as any).userModel.findOne = jest.fn(() => ({ select: () => ({ exec: async () => ({ mobile: '919000000013' }) }) }));
        const spy = jest.spyOn(svc, 'expireAccount').mockResolvedValue();
        await svc.delete('77', 'User deleted: SESSION_REVOKED');
        expect(spy).toHaveBeenCalledWith('919000000013', 'User deleted: SESSION_REVOKED');
    });
});

// Hotfix 2026-11-30: AUTH_KEY_DUPLICATED is a connection collision (CMS's own second connect, or CMS next to tg-aut /
// promote), never proof the pool key or the account is dead. It retires nothing from CMS.
describe('AUTH_KEY_DUPLICATED retires nothing', () => {
    it('guard: refused even with the pool session as the failed session', () => {
        expect(decidePoolRetire({ reason: 'Permanent connection error: AUTH_KEY_DUPLICATED', poolSession: POOL, evidence: { failedSession: POOL } }))
            .toEqual({ allow: false, why: 'auth_key_duplicated' });
    });

    it('guard: an account-wide token in the same reason still retires; an operator still decides', () => {
        expect(decidePoolRetire({ reason: 'AUTH_KEY_DUPLICATED USER_DEACTIVATED_BAN', poolSession: POOL, evidence: { failedSession: USERS } }).allow).toBe(true);
        expect(decidePoolRetire({ reason: 'AUTH_KEY_DUPLICATED', poolSession: POOL, evidence: { operator: true } }).allow).toBe(true);
    });

    it('expireAccount: no users write and no pool cascade', async () => {
        const updateMany = jest.fn(() => ({ exec: async () => ({}) }));
        const model = { updateMany, find: jest.fn(() => ({ select: () => ({ lean: () => ({ exec: async () => [{ _id: 'b', session: POOL }] }) }) })) };
        const buffer = { markAsInactive: jest.fn(async () => null) };
        const promote = { markAsInactive: jest.fn(async () => null) };
        const svc = new UsersService(model as any, {} as any, {} as any, {} as any, buffer as any, promote as any);
        await svc.expireAccount('919000000014', 'Permanent connection error: AUTH_KEY_DUPLICATED', undefined, { failedSession: POOL });
        expect(updateMany).not.toHaveBeenCalled();
        expect(buffer.markAsInactive).not.toHaveBeenCalled();
        expect(promote.markAsInactive).not.toHaveBeenCalled();
    });
});

// Hotfix 2026-11-30: the connection manager asks this before a default (users-session) connect.
describe('UsersService.defaultConnectVerdict', () => {
    function makeSvc(poolDoc: unknown, dbOpts: { lease?: unknown } = {}) {
        const { db } = makeDb(dbOpts);
        const model = { db };
        const buffer = { findOne: jest.fn(async () => poolDoc) };
        const promote = { findOne: jest.fn(async () => null) };
        return new UsersService(model as any, {} as any, {} as any, {} as any, buffer as any, promote as any);
    }

    it('a distinct backup: allowed, no lease read needed', async () => {
        await expect(makeSvc({ session: POOL }).defaultConnectVerdict('919000000015', USERS)).resolves.toEqual({ allow: true });
    });

    it('the pool key, held by a live lease: refused', async () => {
        const v = await makeSvc({ session: POOL, inUse: false }, { lease: { holder: { kind: 'live' } } }).defaultConnectVerdict('919000000016', POOL);
        expect(v).toMatchObject({ allow: false, why: expect.stringContaining('live_lease') });
    });

    it('the pool key, assigned as a main (inUse): refused', async () => {
        const v = await makeSvc({ session: POOL, inUse: true }).defaultConnectVerdict('919000000017', POOL);
        expect(v).toMatchObject({ allow: false, why: 'in_use' });
    });

    it('the pool key of an idle pre-rotation account: allowed WITH the CMS lease (warmup keeps working, key held)', async () => {
        const svc = makeSvc({ session: POOL, inUse: false });
        const held = { mobile: '919000000018', fence: 1, lost: false, onLost: jest.fn(), release: jest.fn(), abandon: jest.fn() };
        const acquire = jest.spyOn(svc as any, 'acquireDefaultConnectLease').mockResolvedValue({ ok: true, lease: held });
        await expect(svc.defaultConnectVerdict('919000000018', POOL)).resolves.toEqual({ allow: true, lease: held });
        expect(acquire).toHaveBeenCalledWith('919000000018');
    });

    it('the pool key, CMS lease not taken (race or store error): refused', async () => {
        const svc = makeSvc({ session: POOL, inUse: false });
        jest.spyOn(svc as any, 'acquireDefaultConnectLease').mockResolvedValue({ ok: false, reason: 'held', detail: 'holder=cms/cms' });
        await expect(svc.defaultConnectVerdict('919000000018', POOL)).resolves.toEqual({ allow: false, why: 'cms_lease_held holder=cms/cms' });
    });

    it('a distinct backup never takes a lease', async () => {
        const svc = makeSvc({ session: POOL });
        const acquire = jest.spyOn(svc as any, 'acquireDefaultConnectLease');
        await svc.defaultConnectVerdict('919000000015', USERS);
        expect(acquire).not.toHaveBeenCalled();
    });

    it('a pool store read error throws (the caller refuses)', async () => {
        const svc = makeSvc(null);
        (svc as any).bufferClientService.findOne = jest.fn(async () => { throw new Error('not primary'); });
        await expect(svc.defaultConnectVerdict('919000000019', POOL)).rejects.toThrow('not primary');
    });
});
