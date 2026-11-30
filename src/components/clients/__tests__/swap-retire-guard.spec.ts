// Swap holes (audit 2026-11-30). Each test fails on the code before this fix:
//   - search() hid an expired users backup, so the return path retired a live old main as "user document missing";
//   - a formalities failure on the users session retired the old main and skipped its return;
//   - a tg-aut swap reason carried no evidence, so the guard could not tell which session died;
//   - with no live users doc the cutover connect threw "User not found".
import { ClientService } from '../client.service';
import { connectionManager } from '../../Telegram/utils/connection-manager';
import { CMS_LEASE_HOLDER } from '../../shared/cms-pool-lease';

jest.mock('telegram/Helpers', () => ({ ...jest.requireActual('telegram/Helpers'), sleep: jest.fn(() => Promise.resolve()) }));
jest.mock('../../../utils/fetchWithTimeout', () => ({ fetchWithTimeout: jest.fn(() => Promise.resolve({ ok: true })) }));
jest.mock('../../../utils/logbots', () => ({ notifbot: jest.fn(() => 'https://example.test/mock-bot') }));

const OLD = '919000000201';
const NEW = '919000000202';
const existingClient = { clientId: 'c1', mobile: OLD, session: 'main-session', username: 'u', name: 'N', deployKey: null, dbcoll: 'p' };

function makeBuffer(overrides: any = {}) {
    return {
        update: jest.fn().mockResolvedValue({}),
        createOrUpdate: jest.fn().mockResolvedValue({ status: 'active' }),
        findOne: jest.fn().mockResolvedValue({ mobile: OLD, session: 'main-session', channels: 300, tgId: 'tg-pool' }),
        getOrEnsureDistinctUsersBackupSession: jest.fn().mockResolvedValue({ tgId: 'tg-old', mobile: OLD, session: 'backup' }),
        ...overrides,
    };
}

function makeUsers(opts: { live?: any[]; any?: any[] } = {}) {
    return {
        search: jest.fn(async () => opts.live ?? []),
        findByMobileAnyStatus: jest.fn(async () => opts.any ?? opts.live ?? []),
        expireAccount: jest.fn().mockResolvedValue(undefined),
        update: jest.fn().mockResolvedValue(1),
    };
}

function makeTelegram(overrides: any = {}) {
    return {
        getActiveClientSetup: jest.fn().mockReturnValue(null),
        clearActiveClientSetup: jest.fn(),
        updatePrivacyforDeletedAccount: jest.fn().mockResolvedValue(undefined),
        ...overrides,
    };
}

function makeService(opts: { buffer?: any; users?: any; telegram?: any; clientModel?: any } = {}) {
    const clientModel = opts.clientModel ?? {
        findOne: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(null) }),
        db: { collection: jest.fn(() => ({ findOne: jest.fn(async () => null), insertOne: jest.fn(async () => ({})) })) },
    };
    const svc = new ClientService(clientModel as any, (opts.telegram ?? makeTelegram()) as any, (opts.buffer ?? makeBuffer()) as any, (opts.users ?? makeUsers()) as any);
    jest.spyOn(svc as any, 'notify').mockResolvedValue(undefined);
    jest.spyOn(svc as any, 'isAlreadyRetired').mockResolvedValue(false);
    return svc;
}

beforeEach(() => {
    jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue(undefined as any);
    jest.spyOn(connectionManager, 'takeTeardownFailure').mockReturnValue(false);
});
afterEach(() => jest.restoreAllMocks());

describe('old main return', () => {
    it('only an EXPIRED users doc: the old main is returned, never retired', async () => {
        const buffer = makeBuffer();
        const users = makeUsers({ live: [], any: [{ mobile: OLD, tgId: 'tg-old', session: 'backup', expired: true }] });
        const svc = makeService({ buffer, users });
        await (svc as any).handleReplacedClient(existingClient, OLD, false, true, 2);
        expect(users.expireAccount).not.toHaveBeenCalled();
        expect(buffer.createOrUpdate).toHaveBeenCalledWith(OLD, expect.objectContaining({ tgId: 'tg-old', session: 'main-session' }), expect.anything());
    });

    it('no users doc at all: tgId from the pool doc, still returned', async () => {
        const buffer = makeBuffer();
        const users = makeUsers({ live: [], any: [] });
        const svc = makeService({ buffer, users });
        await (svc as any).handleReplacedClient(existingClient, OLD, false, true, 2);
        expect(users.expireAccount).not.toHaveBeenCalled();
        expect(buffer.createOrUpdate).toHaveBeenCalledWith(OLD, expect.objectContaining({ tgId: 'tg-pool' }), expect.anything());
    });

    it('formalities fail on a dead users session: users doc only, old main still returned', async () => {
        const buffer = makeBuffer();
        const users = makeUsers({ live: [{ mobile: OLD, tgId: 'tg-old', session: 'backup' }] });
        const telegram = makeTelegram({ updatePrivacyforDeletedAccount: jest.fn().mockRejectedValue(Object.assign(new Error('AUTH_KEY_UNREGISTERED'), { errorMessage: 'AUTH_KEY_UNREGISTERED' })) });
        const svc = makeService({ buffer, users, telegram });
        await (svc as any).handleReplacedClient(existingClient, OLD, true, true, 2);
        expect(buffer.createOrUpdate).toHaveBeenCalledWith(OLD, expect.objectContaining({ session: 'main-session' }), expect.anything());
        // Never the retire cascade with main evidence; at most the users-session-only expiry (guard decides).
        for (const call of users.expireAccount.mock.calls) {
            expect(call[3]).toBeUndefined();
            expect(call[1]).toMatch(/^Formalities: /);
        }
    });

    it('formalities fail with User not found (every backup expired): old main still returned', async () => {
        const buffer = makeBuffer();
        const users = makeUsers({ live: [], any: [{ mobile: OLD, tgId: 'tg-old', session: 'backup', expired: true }] });
        const telegram = makeTelegram({ updatePrivacyforDeletedAccount: jest.fn().mockRejectedValue(new Error('[Connection Manager]\nUser not found : x')) });
        const svc = makeService({ buffer, users, telegram });
        await (svc as any).handleReplacedClient(existingClient, OLD, true, true, 2);
        expect(users.expireAccount).not.toHaveBeenCalled();
        expect(buffer.createOrUpdate).toHaveBeenCalled();
    });

    it('a tg-aut swap reason names the main session as the failed one', async () => {
        const users = makeUsers({ live: [{ mobile: OLD, tgId: 'tg-old', session: 'backup' }] });
        const svc = makeService({ users });
        await (svc as any).handleReplacedClient(existingClient, OLD, false, false, 0, 'AUTH_KEY_UNREGISTERED');
        expect(users.expireAccount).toHaveBeenCalledWith(OLD, 'AUTH_KEY_UNREGISTERED', undefined, { failedSession: 'main-session' });
    });
});

// yal-a0 re-review 2026-11-30: hotfix C made expireAccount a silent no-op for AUTH_KEY_DUPLICATED, but the swap still
// logged "Replaced account retired", posted "Inactivated", set no cooldown and left the old main pickable on the key
// Telegram treats as unusable.
describe('old main swapped out on AUTH_KEY_DUPLICATED', () => {
    function notices(svc: any) { return (svc.notify as jest.Mock).mock.calls.map((c) => c[0].title); }

    it('fresh pool key from the live backup: not retired, returned on the FRESH key with the normal cooldown', async () => {
        const buffer = makeBuffer();
        const users = makeUsers({ live: [{ mobile: OLD, tgId: 'tg-old', session: 'backup' }] });
        const telegram = makeTelegram({ createNewSession: jest.fn().mockResolvedValue('fresh-K') });
        const svc = makeService({ buffer, users, telegram });
        await (svc as any).handleReplacedClient(existingClient, OLD, false, true, 2, 'AUTH_KEY_DUPLICATED');
        expect(users.expireAccount).not.toHaveBeenCalled();
        expect(telegram.createNewSession).toHaveBeenCalledWith(OLD);
        const [, dto] = buffer.createOrUpdate.mock.calls[0];
        expect(dto).toMatchObject({ session: 'fresh-K', inUse: false, status: 'active' });
        expect(dto.availableDate).toEqual(expect.any(String));
        expect(notices(svc)).toContain('Key collision');
        expect(notices(svc)).not.toContain('Inactivated');
    });

    it('the users backup IS the duplicated key: no login, buffer row inactive with the reason, users rows untouched', async () => {
        const buffer = makeBuffer();
        const users = makeUsers({ live: [{ mobile: OLD, tgId: 'tg-old', session: 'main-session' }] });
        const telegram = makeTelegram({ createNewSession: jest.fn() });
        const svc = makeService({ buffer, users, telegram });
        await (svc as any).handleReplacedClient(existingClient, OLD, false, true, 2, 'AUTH_KEY_DUPLICATED');
        expect(telegram.createNewSession).not.toHaveBeenCalled();
        expect(users.expireAccount).not.toHaveBeenCalled();
        expect(buffer.createOrUpdate).not.toHaveBeenCalled();
        expect(buffer.update).toHaveBeenCalledWith(OLD, expect.objectContaining({ inUse: false, status: 'inactive', message: expect.stringContaining('AUTH_KEY_DUPLICATED') }));
        expect(notices(svc)).toEqual(['Key collision']);
    });

    it('the new login fails: never retired, never re-pickable on the duplicated key', async () => {
        const buffer = makeBuffer();
        const users = makeUsers({ live: [{ mobile: OLD, tgId: 'tg-old', session: 'backup' }] });
        const telegram = makeTelegram({ createNewSession: jest.fn().mockRejectedValue(new Error('Session creation timed out after 60 s')) });
        const svc = makeService({ buffer, users, telegram });
        await (svc as any).handleReplacedClient(existingClient, OLD, false, true, 2, 'AUTH_KEY_DUPLICATED');
        expect(users.expireAccount).not.toHaveBeenCalled();
        expect(buffer.update).toHaveBeenCalledWith(OLD, expect.objectContaining({ status: 'inactive', inUse: false }));
        expect(buffer.createOrUpdate).not.toHaveBeenCalled();
    });

    it('rescue pass of a duplicated-key main: the rescue reason is not an account verdict, nothing retired', async () => {
        const users = makeUsers({ live: [{ mobile: OLD, tgId: 'tg-old', session: 'backup' }] });
        const svc = makeService({ users });
        const reason = 'DEAD_MAIN_RESCUE: AUTH_KEY_DUPLICATED';
        const evidence = (svc as any).replacedMainEvidence(reason, 'main-session');
        expect(evidence).toEqual({ failedSession: 'main-session' });
        await expect((svc as any).retireReplacedMobile(OLD, reason, undefined, evidence)).resolves.toBe(false);
        expect(users.expireAccount).not.toHaveBeenCalled();
        expect(notices(svc)).toEqual(['Key collision']);
        // A real dead-main rescue keeps its account-level verdict.
        expect((svc as any).replacedMainEvidence('DEAD_MAIN_RESCUE: USER_DEACTIVATED_BAN', 'main-session')).toEqual({ accountWide: true });
    });

    it('no candidate on a duplicate reason: retireReplacedMobile says "not retired", no Inactivated alert', async () => {
        const users = makeUsers({ live: [{ mobile: OLD, tgId: 'tg-old', session: 'backup' }] });
        const svc = makeService({ users });
        await expect((svc as any).retireReplacedMobile(OLD, 'AUTH_KEY_DUPLICATED', undefined, { failedSession: 'main-session' })).resolves.toBe(false);
        expect(users.expireAccount).not.toHaveBeenCalled();
        expect(notices(svc)).toEqual(['Key collision']);
    });
});

describe('cutover connect with no live users doc', () => {
    it('connects the candidate pool session under a cms lease and leaves it before the commit', async () => {
        const order: string[] = [];
        const leases = {
            findOne: jest.fn(async () => null),
            updateOne: jest.fn(async (_f: unknown, u: any) => { if (Array.isArray(u) && u[0].$set.holder === null) order.push('release'); return { matchedCount: 1 }; }),
            findOneAndUpdate: jest.fn(async (..._a: any[]) => { order.push('acquire'); return { _id: NEW, holder: null, fence: 0 }; }),
        };
        const clientModel = {
            findOne: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(existingClient) }),
            db: { collection: jest.fn(() => leases) },
        };
        const telegram = makeTelegram({
            getActiveClientSetup: jest.fn().mockReturnValue({
                clientId: 'c1', existingMobile: OLD, newMobile: NEW, archiveOld: true, formalities: false, days: 1, candidateSession: 'candidate-pool',
            }),
        });
        const users = makeUsers({ live: [] });
        const svc = makeService({ users, telegram, clientModel });
        const getClient = jest.spyOn(connectionManager, 'getClient').mockImplementation(async () => {
            order.push('connect');
            return { getMe: jest.fn(async () => ({ username: 'nu' })) } as any;
        });
        (connectionManager.unregisterClient as jest.Mock).mockImplementation(async () => { order.push('unregister'); });
        jest.spyOn(svc, 'findOne').mockResolvedValue(existingClient as any);
        jest.spyOn(svc as any, 'commitClientCutover').mockImplementation(async () => { order.push('commit'); throw new Error('stop'); });

        await expect(svc.updateClientSession('candidate-pool', NEW, 'c1')).rejects.toThrow('stop');
        expect(getClient).toHaveBeenCalledWith(NEW, expect.objectContaining({ session: 'candidate-pool' }));
        expect(order.slice(0, 5)).toEqual(['acquire', 'connect', 'unregister', 'release', 'commit']);
        expect((leases.findOneAndUpdate.mock.calls[0] as any[])[1][0].$set.holder).toEqual({ $literal: { kind: 'cms', owner: CMS_LEASE_HOLDER.owner, app: 'cms' } });
    });
});

// Owner rule 2026-11-30: "it must ensure working backup session, also it must not be dependency though".
// A buffer with a live pool key and no live backup is a swap candidate; the cutover makes the backup.
describe('swap never depends on the backup', () => {
    const CAND = { mobile: NEW, session: 'cand-pool' };
    const expiredRows = [{ mobile: NEW, tgId: 't', session: 'dead-backup', expired: true, twoFA: true }];
    const freshRows = [{ mobile: NEW, tgId: 't', session: 'fresh-backup', expired: false, twoFA: true }];

    it('stored backup lookup: an expired row is no backup (null); a live one is', async () => {
        const users = makeUsers({ any: expiredRows });
        const svc = makeService({ users });
        await expect((svc as any).storedDistinctBackup(NEW, CAND.session)).resolves.toEqual({ user: null, noUsersRow: false });
        users.findByMobileAnyStatus.mockResolvedValue([...expiredRows, ...freshRows] as any);
        await expect((svc as any).storedDistinctBackup(NEW, CAND.session)).resolves.toEqual({ user: expect.objectContaining({ session: 'fresh-backup' }), noUsersRow: false });
        // No users row at all: the candidate is skipped (nothing invented); an unreadable lookup is no reason to skip.
        users.findByMobileAnyStatus.mockResolvedValue([] as any);
        await expect((svc as any).storedDistinctBackup(NEW, CAND.session)).resolves.toEqual({ user: null, noUsersRow: true });
        users.findByMobileAnyStatus.mockRejectedValue(new Error('db down'));
        await expect((svc as any).storedDistinctBackup(NEW, CAND.session)).resolves.toEqual({ user: null, noUsersRow: false });
    });

    it('usable spares / degraded tiers: only expired rows (2FA on) -> still usable; no 2FA -> not', async () => {
        const users = makeUsers({ any: expiredRows });
        const svc = makeService({ users });
        await expect((svc as any).filterServingUsers([CAND])).resolves.toEqual([CAND]);
        users.findByMobileAnyStatus.mockResolvedValue([{ ...expiredRows[0], twoFA: false }] as any);
        await expect((svc as any).filterServingUsers([CAND])).resolves.toEqual([]);
    });

    it('tier-1 pick: no live backup -> candidate still picked (backupUser null)', async () => {
        const users = makeUsers({ any: expiredRows });
        const svc = makeService({ users });
        jest.spyOn(svc as any, 'isSpamSafeForSwap').mockResolvedValue(true);
        const assertBackup = jest.spyOn(svc as any, 'assertDistinctUserBackupSession');
        const budget = { clientId: 'c1', remaining: 3, spentMs: 0, skipped: [] };
        const pick = await (svc as any).findSafeSetupBufferCandidate([{ ...CAND, availableDate: '2026-01-01' }], 'main-session', budget, {});
        expect(pick).toEqual(expect.objectContaining({ mobile: NEW, session: 'cand-pool', backupUser: null }));
        expect(assertBackup).not.toHaveBeenCalled();
    });
});

describe('cutover connect with a live users doc', () => {
    it('still connects the candidate POOL session under a cms lease, never the users backup', async () => {
        const order: string[] = [];
        const leases = {
            findOne: jest.fn(async () => null),
            updateOne: jest.fn(async (_f: unknown, u: any) => { if (Array.isArray(u) && u[0].$set.holder === null) order.push('release'); return { matchedCount: 1 }; }),
            findOneAndUpdate: jest.fn(async (..._a: any[]) => { order.push('acquire'); return { _id: NEW, holder: null, fence: 0 }; }),
        };
        const clientModel = { findOne: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(existingClient) }), db: { collection: jest.fn(() => leases) } };
        const telegram = makeTelegram({
            getActiveClientSetup: jest.fn().mockReturnValue({
                clientId: 'c1', existingMobile: OLD, newMobile: NEW, archiveOld: true, formalities: false, days: 1, candidateSession: 'candidate-pool',
            }),
        });
        const users = makeUsers({ live: [{ mobile: NEW, tgId: 't', session: 'backup-B' }] });
        const svc = makeService({ users, telegram, clientModel });
        const getClient = jest.spyOn(connectionManager, 'getClient').mockImplementation(async () => {
            order.push('connect');
            return { getMe: jest.fn(async () => ({ username: 'nu' })) } as any;
        });
        (connectionManager.unregisterClient as jest.Mock).mockImplementation(async () => { order.push('unregister'); });
        jest.spyOn(svc, 'findOne').mockResolvedValue(existingClient as any);
        jest.spyOn(svc as any, 'commitClientCutover').mockImplementation(async () => { order.push('commit'); throw new Error('stop'); });

        await expect(svc.updateClientSession('candidate-pool', NEW, 'c1')).rejects.toThrow('stop');
        expect(getClient).toHaveBeenCalledTimes(1);
        expect(getClient).toHaveBeenCalledWith(NEW, expect.objectContaining({ session: 'candidate-pool' }));
        expect(order.slice(0, 5)).toEqual(['acquire', 'connect', 'unregister', 'release', 'commit']);
    });

    it('L3: the destroy timed out -> the cms lease is NOT released (left to its TTL); the cutover goes on', async () => {
        const order: string[] = [];
        const leases = {
            findOne: jest.fn(async () => null),
            updateOne: jest.fn(async (_f: unknown, u: any) => { if (Array.isArray(u) && u[0].$set.holder === null) order.push('release'); return { matchedCount: 1 }; }),
            findOneAndUpdate: jest.fn(async (..._a: any[]) => { order.push('acquire'); return { _id: NEW, holder: null, fence: 0 }; }),
        };
        const clientModel = { findOne: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(existingClient) }), db: { collection: jest.fn(() => leases) } };
        const telegram = makeTelegram({
            getActiveClientSetup: jest.fn().mockReturnValue({
                clientId: 'c1', existingMobile: OLD, newMobile: NEW, archiveOld: true, formalities: false, days: 1, candidateSession: 'candidate-pool',
            }),
        });
        const svc = makeService({ users: makeUsers({ live: [{ mobile: NEW, tgId: 't', session: 'backup-B' }] }), telegram, clientModel });
        jest.spyOn(connectionManager, 'getClient').mockImplementation(async () => { order.push('connect'); return { getMe: jest.fn(async () => ({ username: 'nu' })) } as any; });
        (connectionManager.unregisterClient as jest.Mock).mockImplementation(async () => { order.push('unregister'); });
        (connectionManager.takeTeardownFailure as jest.Mock).mockReturnValue(true);
        jest.spyOn(svc, 'findOne').mockResolvedValue(existingClient as any);
        jest.spyOn(svc as any, 'commitClientCutover').mockImplementation(async () => { order.push('commit'); throw new Error('stop'); });

        await expect(svc.updateClientSession('candidate-pool', NEW, 'c1')).rejects.toThrow('stop');
        expect(order.slice(0, 4)).toEqual(['acquire', 'connect', 'unregister', 'commit']);
        expect(order).not.toContain('release');
    });

    it('pool key held by another holder: no connect, the cutover stops', async () => {
        const leases = {
            findOne: jest.fn(async () => ({ holder: { kind: 'live', app: 'tg-aut' } })),
            updateOne: jest.fn(async () => ({ matchedCount: 1 })),
            findOneAndUpdate: jest.fn(async () => null),
        };
        const clientModel = { findOne: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(existingClient) }), db: { collection: jest.fn(() => leases) } };
        const telegram = makeTelegram({
            getActiveClientSetup: jest.fn().mockReturnValue({
                clientId: 'c1', existingMobile: OLD, newMobile: NEW, archiveOld: true, formalities: false, days: 1, candidateSession: 'candidate-pool',
            }),
        });
        const svc = makeService({ users: makeUsers({ live: [{ mobile: NEW, tgId: 't', session: 'backup-B' }] }), telegram, clientModel });
        const getClient = jest.spyOn(connectionManager, 'getClient');
        jest.spyOn(svc, 'findOne').mockResolvedValue(existingClient as any);
        await expect(svc.updateClientSession('candidate-pool', NEW, 'c1')).rejects.toThrow(/cms lease held/);
        expect(getClient).not.toHaveBeenCalled();
    });
});

describe('cutover makes the backup, never waits on it', () => {
    function cutover(repair: jest.Mock) {
        const order: string[] = [];
        const leases = {
            findOne: jest.fn(async () => null),
            updateOne: jest.fn(async (_f: unknown, u: any) => { if (Array.isArray(u) && u[0].$set.holder === null) order.push('release'); return { matchedCount: 1 }; }),
            findOneAndUpdate: jest.fn(async (..._a: any[]) => ({ _id: NEW, holder: null, fence: 0 })),
        };
        const clientModel = { findOne: jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue(existingClient) }), db: { collection: jest.fn(() => leases) } };
        const telegram = makeTelegram({
            getActiveClientSetup: jest.fn().mockReturnValue({
                clientId: 'c1', existingMobile: OLD, newMobile: NEW, archiveOld: true, formalities: false, days: 1, candidateSession: 'candidate-pool',
            }),
        });
        const buffer = makeBuffer({ repairExpiredBackup: repair });
        const svc = makeService({ buffer, users: makeUsers({ any: [] }), telegram, clientModel });
        const poolClient = { id: 'pool-client' };
        jest.spyOn(connectionManager, 'getClient').mockImplementation(async () => ({ client: poolClient, getMe: jest.fn(async () => ({ username: 'nu' })) }) as any);
        (connectionManager.unregisterClient as jest.Mock).mockImplementation(async () => { order.push('unregister'); });
        jest.spyOn(svc, 'findOne').mockResolvedValue(existingClient as any);
        jest.spyOn(svc as any, 'commitClientCutover').mockImplementation(async () => { order.push('commit'); throw new Error('stop'); });
        return { svc, order, buffer, poolClient };
    }

    it('no live backup: a fresh one is logged in on the pool client under the lease, then the cutover goes on', async () => {
        const repair = jest.fn();
        const { svc, order, buffer, poolClient } = cutover(repair);
        repair.mockImplementation(async () => { order.push('backup'); return 'repaired'; });
        await expect(svc.updateClientSession('candidate-pool', NEW, 'c1')).rejects.toThrow('stop');
        expect(buffer.repairExpiredBackup).toHaveBeenCalledWith(NEW, 'candidate-pool', poolClient, { attempts: 1, timeoutMs: 30_000 }); // M4
        expect(order).toEqual(['backup', 'unregister', 'release', 'commit']);
    });

    it('backup creation throws: the cutover still commits on the pool session', async () => {
        const repair = jest.fn();
        const { svc, order } = cutover(repair);
        repair.mockImplementation(async () => { order.push('backup'); throw new Error('PHONE_CODE_EXPIRED'); });
        await expect(svc.updateClientSession('candidate-pool', NEW, 'c1')).rejects.toThrow('stop');
        expect(order).toEqual(['backup', 'unregister', 'release', 'commit']);
    });

    it('backup creation fails (no users row): the cutover still commits', async () => {
        const repair = jest.fn();
        const { svc, order } = cutover(repair);
        repair.mockImplementation(async () => { order.push('backup'); return 'no_users_row'; });
        await expect(svc.updateClientSession('candidate-pool', NEW, 'c1')).rejects.toThrow('stop');
        expect(order).toContain('commit');
    });

    // Codex review 2026-11-30: a foreign 2FA found by the backup login retires the account; it must never become main.
    it('backup login finds a foreign 2FA: the cutover stops before commit, lease released', async () => {
        const repair = jest.fn();
        const { svc, order } = cutover(repair);
        repair.mockImplementation(async () => { order.push('backup'); throw Object.assign(new Error('PASSWORD_HASH_INVALID'), { errorMessage: 'PASSWORD_HASH_INVALID' }); });
        await expect(svc.updateClientSession('candidate-pool', NEW, 'c1')).rejects.toThrow();
        expect(order).toContain('backup');
        expect(order).toContain('release');
        expect(order).not.toContain('commit');
    });

    // Codex review 2026-11-30: the error came from the candidate pool key, so that key is the evidence.
    it('candidate pool key dead at connect: expired with the candidate session as evidence', async () => {
        const { svc, buffer } = cutover(jest.fn());
        const users = (svc as any).usersService;
        users.expireAccount = jest.fn(async () => undefined);
        (connectionManager.getClient as jest.Mock).mockRejectedValue(Object.assign(new Error('AUTH_KEY_UNREGISTERED'), { errorMessage: 'AUTH_KEY_UNREGISTERED', code: 401 }));
        await expect(svc.updateClientSession('candidate-pool', NEW, 'c1')).rejects.toThrow(/AUTH_KEY_UNREGISTERED/);
        expect(users.expireAccount).toHaveBeenCalledWith(NEW, expect.stringContaining('AUTH_KEY_UNREGISTERED'), undefined, { failedSession: 'candidate-pool' });
        expect(buffer.repairExpiredBackup).not.toHaveBeenCalled();
    });
});
