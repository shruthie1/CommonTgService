// Single-mobile pool-session check (2026-11-30): POST /{promote,buffer}clients/health-check/:mobile.
// Recovery of falsely retired rows: test the POOL session of an INACTIVE row, report alive/dead/skipped,
// never reactivate, never use or touch the users session, never connect a key a live process holds.
jest.mock('telegram/Helpers', () => ({ ...jest.requireActual('telegram/Helpers'), sleep: jest.fn(async () => undefined) }));
jest.mock('../../../utils/fetchWithTimeout', () => ({ fetchWithTimeout: jest.fn(async () => ({ ok: true })) }));
jest.mock('../../../utils/logbots', () => ({ notifbot: jest.fn(() => 'https://example.test/mock-bot') }));
jest.mock('../organic-activity', () => ({ ...jest.requireActual('../organic-activity'), performOrganicActivity: jest.fn(async () => undefined) }));
jest.mock('../../../utils/telegram-utils/channelinfo', () => ({ channelInfo: jest.fn(async () => ({ ids: ['a', 'b'] })) }));

import { NotFoundException } from '@nestjs/common';
import { BaseClientDocument, BaseClientService, ClientConfig } from '../base-client.service';
import { connectionManager } from '../../Telegram/utils/connection-manager';
import { PromoteClientController } from '../../promote-clients/promote-client.controller';
import { BufferClientController } from '../../buffer-clients/buffer-client.controller';

const POOL = 'pool-session-A';

function makeDb(opts: { lease?: unknown } = {}) {
    const insertOne = jest.fn(async () => ({ acknowledged: true }));
    const db = {
        collection: jest.fn((name: string) => {
            if (name === 'accountRoleEvents') return { insertOne };
            if (name === 'accountLeases') return { findOne: jest.fn(async () => opts.lease ?? null) };
            return { findOne: jest.fn(async () => null) };
        }),
    };
    return { db, insertOne };
}

class CheckTestService extends BaseClientService<BaseClientDocument> {
    public readonly updateMock = jest.fn(async (mobile: string, dto: any) => ({ mobile, clientId: 'c1', ...dto }));
    public readonly usersMock: { expireAccount: jest.Mock; findByMobileAnyStatus: jest.Mock };
    constructor(private readonly mockModel: any, public poolDoc: any) {
        const usersMock = { expireAccount: jest.fn(async () => undefined), findByMobileAnyStatus: jest.fn(async () => []) };
        super({ hasActiveClientSetup: () => false, getActiveClientSetupMobiles: () => [] } as any, usersMock as any, {} as any, {} as any, {} as any, {} as any,
            { sendMessageByCategory: jest.fn(async () => undefined) } as any, 'CheckTestService');
        this.usersMock = usersMock;
    }
    protected otherPoolModel(): any { return null; }
    get model(): any { return this.mockModel; }
    get clientType(): 'buffer' | 'promote' { return 'promote'; }
    get config(): ClientConfig { return {} as ClientConfig; }
    async updateUsername(): Promise<number> { return 0; }
    async findOne(): Promise<any> { return this.poolDoc; }
    async update(mobile: string, dto: any, opts?: { onBeforeStatus?: (s: string | null) => void }): Promise<any> {
        const after = await this.updateMock(mobile, dto);
        opts?.onBeforeStatus?.(this.poolDoc?.status ?? null);
        return after;
    }
}

const statusWrites = (svc: CheckTestService) => svc.updateMock.mock.calls.filter(([, dto]) => 'status' in dto && dto.status !== 'inactive');
const activeWrites = (svc: CheckTestService) => svc.updateMock.mock.calls.filter(([, dto]) => dto.status === 'active');

// The CMS accountLeases lease (2026-11-30) is covered in retire-guard-holes / cms-pool-lease specs; free here.
beforeEach(() => {
    jest.spyOn(BaseClientService.prototype as any, 'acquirePoolLease')
        .mockResolvedValue({ ok: true, lease: { mobile: '', fence: 1, lost: false, onLost: () => undefined, release: async () => undefined } });
});
afterEach(() => jest.restoreAllMocks());

describe('checkPoolSession (single mobile)', () => {
    it('inactive row, live pool session: alive, connects with the POOL session, no reactivation', async () => {
        const { db } = makeDb();
        const svc = new CheckTestService({ db }, { mobile: '919000000101', status: 'inactive', session: POOL, inUse: false, lastChecked: new Date() });
        const markAsActive = jest.spyOn(svc as any, 'markAsActive');
        const getClient = jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const res = await svc.checkPoolSession('919000000101');
        expect(res).toEqual({ mobile: '****0101', result: 'alive', reason: 'pool_session_ok' });
        expect(getClient).toHaveBeenCalledTimes(1);
        expect(getClient).toHaveBeenCalledWith('919000000101', expect.objectContaining({ session: POOL }));
        expect(markAsActive).not.toHaveBeenCalled();
        expect(activeWrites(svc)).toEqual([]);
        expect(statusWrites(svc)).toEqual([]);
        expect(svc.usersMock.expireAccount).not.toHaveBeenCalled();
    });

    it('busy (live lease): skipped, no connect, no writes', async () => {
        const { db } = makeDb({ lease: { _id: '919000000102', holder: { kind: 'live', app: 'promote' } } });
        const svc = new CheckTestService({ db }, { mobile: '919000000102', status: 'inactive', session: POOL, inUse: false });
        const getClient = jest.spyOn(connectionManager, 'getClient');
        const unregister = jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const res = await svc.checkPoolSession('919000000102');
        expect(res.result).toBe('skipped');
        expect(res.reason).toMatch(/lease/);
        expect(getClient).not.toHaveBeenCalled();
        expect(unregister).not.toHaveBeenCalled();
        expect(svc.updateMock.mock.calls.filter(([, dto]) => 'status' in dto)).toEqual([]);
    });

    it('no pool session: skipped, never falls back to the users session', async () => {
        const { db } = makeDb();
        const svc = new CheckTestService({ db }, { mobile: '919000000103', status: 'inactive', session: '' });
        const getClient = jest.spyOn(connectionManager, 'getClient');
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const res = await svc.checkPoolSession('919000000103');
        expect(res).toEqual({ mobile: '****0103', result: 'skipped', reason: 'no_pool_session' });
        expect(getClient).not.toHaveBeenCalled();
    });

    it('dead pool session: dead, row stays inactive with the reason, no reactivation', async () => {
        const { db } = makeDb();
        const svc = new CheckTestService({ db }, { mobile: '919000000104', status: 'inactive', session: POOL, inUse: false });
        const getClient = jest.spyOn(connectionManager, 'getClient').mockRejectedValue(new Error('AUTH_KEY_UNREGISTERED'));
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const res = await svc.checkPoolSession('919000000104');
        expect(getClient).toHaveBeenCalledWith('919000000104', expect.objectContaining({ session: POOL }));
        expect(res).toEqual({ mobile: '****0104', result: 'dead', reason: expect.stringContaining('AUTH_KEY_UNREGISTERED') });
        expect(activeWrites(svc)).toEqual([]);
        const inactive = svc.updateMock.mock.calls.filter(([, dto]) => dto.status === 'inactive');
        expect(inactive.length).toBeLessThanOrEqual(1);
        if (inactive.length) expect(inactive[0][1].message).toContain('AUTH_KEY_UNREGISTERED');
    });

    it('transient error: skipped with the error, row untouched', async () => {
        const { db } = makeDb();
        const svc = new CheckTestService({ db }, { mobile: '919000000105', status: 'inactive', session: POOL, inUse: false });
        jest.spyOn(connectionManager, 'getClient').mockRejectedValue(new Error('getMe TimeOut for 919000000105\napiId: 1\napiHash:secret'));
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const res = await svc.checkPoolSession('919000000105');
        expect(res.result).toBe('skipped');
        expect(res.reason).toMatch(/^error: /);
        expect(res.reason).not.toContain('919000000105');
        expect(res.reason).not.toContain('secret');
        expect(svc.updateMock.mock.calls.filter(([, dto]) => 'status' in dto)).toEqual([]);
    });

    it('unknown mobile: 404', async () => {
        const { db } = makeDb();
        const svc = new CheckTestService({ db }, null);
        await expect(svc.checkPoolSession('919000000106')).rejects.toBeInstanceOf(NotFoundException);
    });
});

describe('controllers route to checkPoolSession', () => {
    it.each([
        ['promote', PromoteClientController],
        ['buffer', BufferClientController],
    ])('%s POST health-check/:mobile', async (_k, Ctrl: any) => {
        const out = { mobile: '****0107', result: 'alive', reason: 'pool_session_ok' };
        const service = { checkPoolSession: jest.fn(async () => out) };
        const ctrl = new Ctrl(service);
        await expect(ctrl.checkPoolSession('919000000107')).resolves.toBe(out);
        expect(service.checkPoolSession).toHaveBeenCalledWith('919000000107');
        const route = Reflect.getMetadata('path', Ctrl.prototype.checkPoolSession);
        const method = Reflect.getMetadata('method', Ctrl.prototype.checkPoolSession);
        expect(route).toBe('health-check/:mobile');
        expect(method).toBe(1); // RequestMethod.POST
    });
});

// Hotfix 2026-11-30.
describe('health check: collisions and busy skips', () => {
    it('AUTH_KEY_DUPLICATED on the pool key: no retire, not reported dead', async () => {
        const { db } = makeDb();
        const svc = new CheckTestService({ db }, { mobile: '919000000108', status: 'active', session: POOL, inUse: false });
        jest.spyOn(connectionManager, 'getClient').mockRejectedValue(Object.assign(new Error('AUTH_KEY_DUPLICATED'), { errorMessage: 'AUTH_KEY_DUPLICATED', code: 406 }));
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const deactivate = jest.spyOn(svc as any, 'deactivateClient');
        const res = await svc.checkPoolSession('919000000108');
        expect(res.result).toBe('skipped');
        expect(deactivate).not.toHaveBeenCalled();
        expect(svc.updateMock.mock.calls.filter(([, dto]) => 'status' in dto)).toEqual([]);
        expect(svc.usersMock.expireAccount).not.toHaveBeenCalled();
    });

    it('busy (live lease) is not a pass: the warmup gate must not go on to connect', async () => {
        const { db } = makeDb({ lease: { _id: '919000000109', holder: { kind: 'live', app: 'promote' } } });
        const svc = new CheckTestService({ db }, { mobile: '919000000109', status: 'active', session: POOL, inUse: false });
        const getClient = jest.spyOn(connectionManager, 'getClient');
        const out = await (svc as any).runHealthCheck('919000000109');
        expect(out).toMatchObject({ passed: false, performed: false });
        expect(getClient).not.toHaveBeenCalled();
    });

    it('busy (cms lease held elsewhere) is not a pass', async () => {
        const { db } = makeDb();
        const svc = new CheckTestService({ db }, { mobile: '919000000110', status: 'active', session: POOL, inUse: false });
        (BaseClientService.prototype as any).acquirePoolLease.mockResolvedValue({ ok: false, reason: 'held', detail: 'holder=cms/cms' });
        const out = await (svc as any).runHealthCheck('919000000110');
        expect(out).toMatchObject({ passed: false, performed: false });
    });
});
