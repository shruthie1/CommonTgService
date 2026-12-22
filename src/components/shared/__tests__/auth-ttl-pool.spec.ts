// 365-day session TTL on pool accounts (owner 2026-12-23): set only on CMS connects that already exist and hold
// the pool key under the CMS lease (health check), or on the settling step of a new enrolment. Never a new connect,
// never on a key a live process holds, never a retire or a status change because the TTL call failed.
jest.mock('telegram/Helpers', () => ({ ...jest.requireActual('telegram/Helpers'), sleep: jest.fn(async () => undefined) }));
jest.mock('../../../utils/fetchWithTimeout', () => ({ fetchWithTimeout: jest.fn(async () => ({ ok: true })) }));
jest.mock('../../../utils/logbots', () => ({ notifbot: jest.fn(() => 'https://example.test/mock-bot') }));
jest.mock('../organic-activity', () => ({ ...jest.requireActual('../organic-activity'), performOrganicActivity: jest.fn(async () => undefined) }));
jest.mock('../../../utils/telegram-utils/channelinfo', () => ({ channelInfo: jest.fn(async () => ({ ids: ['a', 'b'] })) }));

import { BaseClientDocument, BaseClientService, ClientConfig } from '../base-client.service';
import { connectionManager } from '../../Telegram/utils/connection-manager';

const POOL = 'pool-session-A';
const NOW = new Date('2026-12-23T06:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

function makeDb(opts: { lease?: unknown } = {}) {
    return {
        collection: jest.fn((name: string) => {
            if (name === 'accountRoleEvents') return { insertOne: jest.fn(async () => ({ acknowledged: true })) };
            if (name === 'accountLeases') return { findOne: jest.fn(async () => opts.lease ?? null) };
            return { findOne: jest.fn(async () => null) };
        }),
    };
}

class TtlTestService extends BaseClientService<BaseClientDocument> {
    public readonly updateMock = jest.fn(async (mobile: string, dto: any) => ({ mobile, clientId: 'c1', ...dto }));
    constructor(private readonly mockModel: any, public poolDoc: any) {
        super({ hasActiveClientSetup: () => false, getActiveClientSetupMobiles: () => [] } as any,
            { expireAccount: jest.fn(async () => undefined), findByMobileAnyStatus: jest.fn(async () => []) } as any,
            {} as any, {} as any, {} as any, {} as any, { sendMessageByCategory: jest.fn(async () => undefined) } as any, 'TtlTestService');
    }
    protected otherPoolModel(): any { return null; }
    get model(): any { return this.mockModel; }
    get clientType(): 'buffer' | 'promote' { return 'buffer'; }
    get config(): ClientConfig { return {} as ClientConfig; }
    async updateUsername(): Promise<number> { return 0; }
    async findOne(): Promise<any> { return this.poolDoc; }
    async update(mobile: string, dto: any): Promise<any> { return this.updateMock(mobile, dto); }
}

const ttlWrites = (svc: TtlTestService) =>
    svc.updateMock.mock.calls
        .filter(([, dto]) => 'authTtlCheckedAt' in dto)
        .map(([mobile, dto]) => [mobile, Object.fromEntries(Object.entries(dto).filter(([k]) => k.startsWith('authTtl')))]);
const statusWrites = (svc: TtlTestService) => svc.updateMock.mock.calls.filter(([, dto]) => 'status' in dto);

function manager(result: unknown) {
    return { client: {}, setAuthorizationTTL: jest.fn(async () => result), updatePrivacyforDeletedAccount: jest.fn(async () => undefined) };
}

let release: jest.Mock;
beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
    release = jest.fn(async () => undefined);
    jest.spyOn(BaseClientService.prototype as any, 'acquirePoolLease')
        .mockResolvedValue({ ok: true, lease: { mobile: '', fence: 1, lost: false, onLost: () => undefined, release } });
    jest.spyOn(BaseClientService.prototype as any, 'ensureBackupOnPoolClient').mockResolvedValue(undefined);
    jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
});
afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
});

describe('pool health check (pool key, CMS lease)', () => {
    it('sets the TTL on the pool-key connect, stores it on the pool doc, logs one line, before the lease ends', async () => {
        const svc = new TtlTestService({ db: makeDb() }, { mobile: '919000001234', status: 'active', session: POOL, inUse: false });
        const tg = manager({ before: 180, outcome: 'set' });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        const log = jest.spyOn((svc as any).logger, 'log');
        const res = await (svc as any).runHealthCheck('919000001234');
        expect(res).toMatchObject({ passed: true, performed: true });
        expect(tg.setAuthorizationTTL).toHaveBeenCalledTimes(1);
        expect(tg.setAuthorizationTTL.mock.invocationCallOrder[0]).toBeLessThan(release.mock.invocationCallOrder[0]);
        expect(ttlWrites(svc)).toEqual([['919000001234', { authTtlDays: 365, authTtlCheckedAt: NOW }]]);
        expect(log.mock.calls.map((c) => c[0])).toContain('[auth-ttl] mobile=****1234 before=180 outcome=set');
    });

    it('skips the TTL call while the pool doc holds a 365 result under 30 days old', async () => {
        const svc = new TtlTestService({ db: makeDb() }, {
            mobile: '919000001234', status: 'active', session: POOL, inUse: false,
            authTtlDays: 365, authTtlCheckedAt: new Date(NOW.getTime() - 10 * DAY),
        });
        const tg = manager({ before: 365, outcome: 'already365' });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        await (svc as any).runHealthCheck('919000001234');
        expect(tg.setAuthorizationTTL).not.toHaveBeenCalled();
        expect(ttlWrites(svc)).toEqual([]);
    });

    it('a key a live process holds: no connect, no TTL', async () => {
        const svc = new TtlTestService({ db: makeDb({ lease: { _id: '919000001234', holder: { kind: 'live', app: 'tg-aut' } } }) },
            { mobile: '919000001234', status: 'active', session: POOL, inUse: false });
        const getClient = jest.spyOn(connectionManager, 'getClient');
        const res = await (svc as any).runHealthCheck('919000001234');
        expect(res.performed).toBe(false);
        expect(getClient).not.toHaveBeenCalled();
        expect(ttlWrites(svc)).toEqual([]);
    });

    it('no pool session (users-session connect, no CMS lease): no TTL', async () => {
        const svc = new TtlTestService({ db: makeDb() }, { mobile: '919000001234', status: 'active', session: '', inUse: false });
        const tg = manager({ before: 180, outcome: 'set' });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        await (svc as any).runHealthCheck('919000001234');
        expect(tg.setAuthorizationTTL).not.toHaveBeenCalled();
    });

    it('TTL failed (FROZEN_METHOD_INVALID): check still passes, no status write, no retire, one call', async () => {
        const svc = new TtlTestService({ db: makeDb() }, { mobile: '919000001234', status: 'active', session: POOL, inUse: false });
        const tg = manager({ before: 30, outcome: 'failed', error: '420: FROZEN_METHOD_INVALID' });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        const deactivate = jest.spyOn(svc as any, 'deactivateClient');
        const warn = jest.spyOn((svc as any).logger, 'warn');
        const res = await (svc as any).runHealthCheck('919000001234');
        expect(res).toMatchObject({ passed: true, performed: true });
        expect(tg.setAuthorizationTTL).toHaveBeenCalledTimes(1);
        expect(deactivate).not.toHaveBeenCalled();
        expect(statusWrites(svc)).toEqual([]);
        expect(ttlWrites(svc)).toEqual([['919000001234', { authTtlDays: 30, authTtlCheckedAt: NOW }]]);
        expect(warn.mock.calls.map((c) => c[0])).toContain('[auth-ttl] mobile=****1234 before=30 outcome=failed error=420: FROZEN_METHOD_INVALID');
    });
});

describe('warmup settling step (set_privacy, new enrolment)', () => {
    it('sets the TTL on the same connect and stores it with privacyUpdatedAt in one write', async () => {
        const svc = new TtlTestService({ db: makeDb() }, null);
        const tg = manager({ before: 7, outcome: 'set' });
        const getClient = jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        const doc: any = { mobile: '919000001234', warmupPhase: 'settling' };
        expect(await (svc as any).updatePrivacySettings(doc, {}, 0)).toBe(1);
        expect(getClient).toHaveBeenCalledTimes(1);
        expect(tg.setAuthorizationTTL).toHaveBeenCalledTimes(1);
        expect(svc.updateMock).toHaveBeenCalledTimes(1);
        expect(svc.updateMock.mock.calls[0][1]).toMatchObject({ authTtlDays: 365, authTtlCheckedAt: NOW, privacyUpdatedAt: NOW, failedUpdateAttempts: 0 });
    });

    it('a failed TTL never fails the step and retires nothing', async () => {
        const svc = new TtlTestService({ db: makeDb() }, null);
        const tg = manager({ before: null, outcome: 'failed', error: 'FROZEN_METHOD_INVALID' });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        const deactivate = jest.spyOn(svc as any, 'deactivateClient');
        expect(await (svc as any).updatePrivacySettings({ mobile: '919000001234' }, {}, 0)).toBe(1);
        expect(deactivate).not.toHaveBeenCalled();
        expect(svc.updateMock.mock.calls[0][1]).toMatchObject({ authTtlCheckedAt: NOW, privacyUpdatedAt: NOW, failedUpdateAttempts: 0 });
        expect(svc.updateMock.mock.calls[0][1]).not.toHaveProperty('authTtlDays');
    });

    it('skips the TTL call when the doc already holds a fresh 365 result', async () => {
        const svc = new TtlTestService({ db: makeDb() }, null);
        const tg = manager({ before: 365, outcome: 'already365' });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        await (svc as any).updatePrivacySettings({ mobile: '919000001234', authTtlDays: 365, authTtlCheckedAt: new Date(NOW.getTime() - DAY) }, {}, 0);
        expect(tg.setAuthorizationTTL).not.toHaveBeenCalled();
        expect(svc.updateMock.mock.calls[0][1]).not.toHaveProperty('authTtlCheckedAt');
    });
});
