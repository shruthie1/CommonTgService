// Old-main hide retry (owner 2026-12-26): one state on the buffer doc (privacyHide), one retry path (the buffer
// reconnect run's pool-key health check, under the CMS lease), doubling waits, 6 attempts at most, a permanent error
// never retried (the account is retired). Never a connect on a key a live or parked process holds.
jest.mock('telegram/Helpers', () => ({ ...jest.requireActual('telegram/Helpers'), sleep: jest.fn(async () => undefined) }));
jest.mock('../../../utils/fetchWithTimeout', () => ({ fetchWithTimeout: jest.fn(async () => ({ ok: true })) }));
jest.mock('../../../utils/logbots', () => ({ notifbot: jest.fn(() => 'https://example.test/mock-bot') }));
jest.mock('../organic-activity', () => ({ ...jest.requireActual('../organic-activity'), performOrganicActivity: jest.fn(async () => undefined) }));
jest.mock('../../../utils/telegram-utils/channelinfo', () => ({ channelInfo: jest.fn(async () => ({ ids: ['a', 'b'] })) }));

import { BaseClientDocument, BaseClientService, ClientConfig } from '../base-client.service';
import { connectionManager } from '../../Telegram/utils/connection-manager';
import { PRIVACY_HIDE_MAX_ATTEMPTS, privacyHideAfterFailure, privacyHideDue } from '../old-main-hide';

const POOL = 'pool-session-A';
const MOBILE = '919000001234';
const NOW = new Date('2026-12-26T06:00:00.000Z');
const HOUR = 60 * 60 * 1000;

function makeDb(opts: { lease?: unknown } = {}) {
    return {
        collection: jest.fn((name: string) => {
            if (name === 'accountRoleEvents') return { insertOne: jest.fn(async () => ({ acknowledged: true })) };
            if (name === 'accountLeases') return { findOne: jest.fn(async () => opts.lease ?? null) };
            return { findOne: jest.fn(async () => null) };
        }),
    };
}

class HideTestService extends BaseClientService<BaseClientDocument> {
    public readonly updateMock = jest.fn(async (mobile: string, dto: any) => ({ mobile, clientId: 'c1', ...dto }));
    public readonly notices = jest.fn(async (_input: any) => true);
    constructor(private readonly mockModel: any, public poolDoc: any) {
        super({ hasActiveClientSetup: () => false, getActiveClientSetupMobiles: () => [] } as any,
            { expireAccount: jest.fn(async () => undefined), findByMobileAnyStatus: jest.fn(async () => []) } as any,
            {} as any, {} as any, {} as any, {} as any, { sendMessageByCategory: jest.fn(async () => undefined) } as any, 'HideTestService');
    }
    protected otherPoolModel(): any { return null; }
    get model(): any { return this.mockModel; }
    get clientType(): 'buffer' | 'promote' { return 'buffer'; }
    get config(): ClientConfig { return {} as ClientConfig; }
    async updateUsername(): Promise<number> { return 0; }
    async findOne(): Promise<any> { return this.poolDoc; }
    async update(mobile: string, dto: any): Promise<any> { return this.updateMock(mobile, dto); }
    protected sendAccountNotice(input: any): Promise<boolean> { return this.notices(input); }
}

const hideWrites = (svc: HideTestService) => svc.updateMock.mock.calls.filter(([, dto]) => 'privacyHide' in dto).map(([, dto]) => dto.privacyHide);
const pending = (attempts: number, nextAt = new Date(NOW.getTime() - 1000)) => ({ state: 'pending', attempts, nextAt, lastError: 'flood_wait' });
const poolDoc = (privacyHide: unknown) => ({ mobile: MOBILE, status: 'active', session: POOL, inUse: false, privacyHide });
function manager(privacy: () => Promise<void>) {
    return { client: {}, setAuthorizationTTL: jest.fn(async () => ({ before: 365, outcome: 'already365' })), updatePrivacyforDeletedAccount: jest.fn(privacy) };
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

describe('privacyHide state', () => {
    it('doubles the wait from 1 h and gives up at attempt 6', () => {
        const waits = [1, 2, 3, 4, 5, 6].map((n) => privacyHideAfterFailure(n, 'x', NOW.getTime()));
        expect(waits.map((s) => (s.nextAt.getTime() - NOW.getTime()) / HOUR)).toEqual([1, 2, 4, 8, 16, 32]);
        expect(waits.map((s) => s.state)).toEqual(['pending', 'pending', 'pending', 'pending', 'pending', 'failed']);
        expect(PRIVACY_HIDE_MAX_ATTEMPTS).toBe(6);
    });

    it('masks long digit runs in the stored error', () => {
        expect(privacyHideAfterFailure(1, 'clients row 919000001234 failed', 0).lastError).toBe('clients row # failed');
    });

    it('is due only when pending and its wait has passed', () => {
        expect(privacyHideDue({ privacyHide: pending(1) as any }, NOW.getTime())).toBe(true);
        expect(privacyHideDue({ privacyHide: pending(1, new Date(NOW.getTime() + 1000)) as any }, NOW.getTime())).toBe(false);
        expect(privacyHideDue({ privacyHide: { ...pending(6), state: 'failed' } as any }, NOW.getTime())).toBe(false);
        expect(privacyHideDue({ privacyHide: null }, NOW.getTime())).toBe(false);
    });
});

describe('retry on the reconnect health check (pool key, CMS lease)', () => {
    it('due: one privacy run on the pool connection before the lease ends; hidden clears the state', async () => {
        const svc = new HideTestService({ db: makeDb() }, poolDoc(pending(1)));
        const tg = manager(async () => undefined);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        const res = await (svc as any).runHealthCheck(MOBILE);
        expect(res).toMatchObject({ passed: true, performed: true });
        expect(tg.updatePrivacyforDeletedAccount).toHaveBeenCalledTimes(1);
        expect(tg.updatePrivacyforDeletedAccount.mock.invocationCallOrder[0]).toBeLessThan(release.mock.invocationCallOrder[0]);
        expect(hideWrites(svc)[0]).toMatchObject({ state: 'pending', attempts: 2 }); // claimed before the connect
        expect(hideWrites(svc)[1]).toBeNull();
    });

    it('not due yet, or no state: no privacy call', async () => {
        for (const state of [pending(2, new Date(NOW.getTime() + HOUR)), null]) {
            const svc = new HideTestService({ db: makeDb() }, poolDoc(state));
            const tg = manager(async () => undefined);
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
            await (svc as any).runHealthCheck(MOBILE);
            expect(tg.updatePrivacyforDeletedAccount).not.toHaveBeenCalled();
            expect(hideWrites(svc)).toEqual([]);
        }
    });

    it('a passing failure (flood): next attempt with a doubled wait; check passes; nothing retired', async () => {
        const svc = new HideTestService({ db: makeDb() }, poolDoc(pending(2)));
        const tg = manager(async () => { throw new Error('Privacy deactivate incomplete: 1 read failure(s), 0 write failure(s) — PhoneCall read: FLOOD_WAIT_30'); });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        const deactivate = jest.spyOn(svc as any, 'deactivateClient').mockResolvedValue(undefined);
        const res = await (svc as any).runHealthCheck(MOBILE);
        expect(res).toMatchObject({ passed: true, performed: true });
        expect(deactivate).not.toHaveBeenCalled();
        const [, next] = hideWrites(svc);
        expect(next).toMatchObject({ state: 'pending', attempts: 3 });
        expect(next.nextAt.getTime() - NOW.getTime()).toBe(4 * HOUR);
        expect(svc.notices).not.toHaveBeenCalled();
    });

    it('attempt 6 fails: state failed, one warning, never tried again', async () => {
        const svc = new HideTestService({ db: makeDb() }, poolDoc(pending(5)));
        const tg = manager(async () => { throw new Error('Privacy deactivate incomplete: 0 read failure(s), 1 write failure(s) — Forwards write: INTERNAL'); });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        await (svc as any).runHealthCheck(MOBILE);
        const [, next] = hideWrites(svc);
        expect(next).toMatchObject({ state: 'failed', attempts: 6 });
        expect(svc.notices).toHaveBeenCalledTimes(1);
        expect(privacyHideDue({ privacyHide: next }, NOW.getTime() + 365 * 24 * HOUR)).toBe(false);
    });

    it('a permanent error (frozen): no retry state, the account is retired with the pool session as evidence', async () => {
        const svc = new HideTestService({ db: makeDb() }, poolDoc(pending(1)));
        const tg = manager(async () => { throw new Error('Privacy deactivate incomplete: 5 read failure(s), 0 write failure(s) — PhoneCall read: FROZEN_METHOD_INVALID'); });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(svc as any, 'buildPermanentAccountReason').mockImplementation(async (m: any) => m);
        const deactivate = jest.spyOn(svc as any, 'deactivateClient').mockResolvedValue(undefined);
        const res = await (svc as any).runHealthCheck(MOBILE);
        expect(res).toMatchObject({ passed: false, performed: true, permanent: true });
        expect(deactivate).toHaveBeenCalledWith(MOBILE, expect.stringContaining('FROZEN_METHOD_INVALID'), expect.objectContaining({ permanent: true, evidence: { failedSession: POOL } }));
        expect(hideWrites(svc)).toHaveLength(1); // only the claim; no retry state after it
        expect(svc.notices).not.toHaveBeenCalled();
    });

    it('the connect fails before the hide: the attempt still counts and nextAt moves (the cap holds)', async () => {
        const svc = new HideTestService({ db: makeDb() }, poolDoc(pending(2)));
        jest.spyOn(connectionManager, 'getClient').mockRejectedValue(new Error('connect timeout'));
        jest.spyOn(svc as any, 'deactivateClient').mockResolvedValue(undefined);
        const res = await (svc as any).runHealthCheck(MOBILE);
        expect(res).toMatchObject({ passed: false, performed: true });
        const writes = hideWrites(svc);
        expect(writes).toHaveLength(1);
        expect(writes[0]).toMatchObject({ state: 'pending', attempts: 3 });
        expect(writes[0].nextAt.getTime() - NOW.getTime()).toBe(4 * HOUR);
        expect(privacyHideDue({ privacyHide: writes[0] }, NOW.getTime())).toBe(false);
    });

    it('the last attempt dies before the hide: failed and one warning', async () => {
        const svc = new HideTestService({ db: makeDb() }, poolDoc(pending(5)));
        jest.spyOn(connectionManager, 'getClient').mockRejectedValue(new Error('connect timeout'));
        await (svc as any).runHealthCheck(MOBILE);
        expect(hideWrites(svc)[0]).toMatchObject({ state: 'failed', attempts: 6 });
        expect(svc.notices).toHaveBeenCalledTimes(1);
    });

    it("a flood: the next try waits for Telegram's flood wait when it is longer than the backoff", async () => {
        const svc = new HideTestService({ db: makeDb() }, poolDoc(pending(1)));
        const flood = Object.assign(new Error('A wait of 36000 seconds is required (caused by account.GetPrivacy)'), { errorMessage: 'FLOOD_WAIT', seconds: 36000 });
        const tg = manager(async () => { throw flood; });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        await (svc as any).runHealthCheck(MOBILE);
        const [, next] = hideWrites(svc);
        expect(next).toMatchObject({ state: 'pending', attempts: 2 });
        expect(next.nextAt.getTime() - NOW.getTime()).toBe(36000 * 1000);
    });

    it('a key a live or parked process holds: no connect, no privacy call, state unchanged', async () => {
        const svc = new HideTestService({ db: makeDb({ lease: { _id: MOBILE, holder: { kind: 'parked', app: 'tg-aut' } } }) }, poolDoc(pending(1)));
        const getClient = jest.spyOn(connectionManager, 'getClient');
        const res = await (svc as any).runHealthCheck(MOBILE);
        expect(res.performed).toBe(false);
        expect(getClient).not.toHaveBeenCalled();
        expect(hideWrites(svc)).toEqual([]);
    });
});

describe('reconnect selection', () => {
    it('a due hide is selected even when the account was connected minutes ago', () => {
        const svc = new HideTestService({ db: makeDb() }, null);
        const filter = (svc as any).reconnectDueFilter(NOW.getTime());
        expect(filter.$or).toHaveLength(2);
        expect(filter.$or[1]).toEqual({ 'privacyHide.state': 'pending', 'privacyHide.nextAt': { $lte: NOW } });
    });

    it('due hides sort first', async () => {
        const docs = [
            { mobile: 'a', lastConnectedAt: new Date(NOW.getTime() - 30 * 24 * HOUR) },
            { mobile: 'b', lastConnectedAt: new Date(NOW.getTime() - HOUR), privacyHide: pending(1) },
        ];
        const model = { db: makeDb(), countDocuments: jest.fn(async () => 2), find: jest.fn(async () => docs) };
        const svc = new HideTestService(model, null);
        const { due } = await (svc as any).selectReconnectCandidates([]);
        expect(due.map((d: any) => d.mobile)).toEqual(['b', 'a']);
    });
});
