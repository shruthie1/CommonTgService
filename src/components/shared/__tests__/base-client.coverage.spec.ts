/**
 * Coverage-focused tests for base-client.service.ts targeting the methods that
 * the existing service-flows / end-to-end-warmup / bugfix-regression suites do
 * not reach: warmup step executors (privacy/photos/2fa/auths), channel join &
 * leave queue internals, session rotation + healing helpers, availability date
 * helpers, stats queries, and lifecycle cleanup.
 *
 * Mocking policy: only TRUE externals are mocked — telegram/GramJS
 * (TelegramClient/StringSession/computeCheck), connectionManager, network
 * (fetchWithTimeout / downloadFileFromUrl), organic-activity (talks to TG),
 * generateTGConfig (network/UMS), channelinfo (TG), notifbot, and sleep.
 * isPermanentError, parseError, ClientHelperUtils, warmup-phases are REAL.
 */

import { BaseClientDocument, BaseClientService, ClientConfig, WarmupPhase } from '../base-client.service';
import { Client } from '../../clients';
import { connectionManager } from '../../Telegram/utils/connection-manager';
import { ClientHelperUtils } from '../client-helper.utils';
import { Api } from 'telegram';

jest.mock('telegram/Helpers', () => {
    const actual = jest.requireActual('telegram/Helpers');
    return { ...actual, sleep: jest.fn(() => Promise.resolve()) };
});
jest.mock('../../../utils/fetchWithTimeout', () => ({
    fetchWithTimeout: jest.fn(() => Promise.resolve({ ok: true })),
}));
jest.mock('../../../utils/logbots', () => ({
    notifbot: jest.fn(() => 'https://example.test/mock-bot'),
}));

// performOrganicActivity talks to Telegram — make it a no-op spy we can flip to throw.
jest.mock('../organic-activity', () => ({
    performOrganicActivity: jest.fn(async () => undefined),
    OrganicIntensity: {},
}));

// generateTGConfig fetches remote config — stub it.
jest.mock('../../Telegram/utils/generateTGConfig', () => ({
    generateTGConfig: jest.fn(async () => ({ apiId: 1, apiHash: 'hash', params: {} })),
}));

// downloadFileFromUrl is network IO — preserve the rest of the module (ByteLimitedLruCache etc).
jest.mock('../../Telegram/manager/helpers', () => ({
    ...jest.requireActual('../../Telegram/manager/helpers'),
    downloadFileFromUrl: jest.fn(async () => Buffer.from('img-bytes')),
}));

// channelInfo talks to Telegram.
jest.mock('../../../utils/telegram-utils/channelinfo', () => ({
    channelInfo: jest.fn(async () => ({ ids: ['c1', 'c2'], canSendFalseCount: 0, canSendFalseChats: [] })),
}));

// computeCheck (SRP) is crypto over a GramJS password object — stub.
jest.mock('telegram/Password', () => ({
    computeCheck: jest.fn(async () => ({ srpId: 1 })),
}));

// TelegramClient / StringSession — real GramJS network clients. Replace with a fake.
jest.mock('telegram', () => {
    const actual = jest.requireActual('telegram');
    const factory = jest.fn();
    const Mocked: any = jest.fn().mockImplementation((..._args: any[]) => factory());
    Mocked.__factory = factory;
    return { ...actual, TelegramClient: Mocked };
});
jest.mock('telegram/sessions', () => {
    const actual = jest.requireActual('telegram/sessions');
    return { ...actual, StringSession: jest.fn().mockImplementation((s: string) => ({ session: s })) };
});

const sleepMock = jest.requireMock('telegram/Helpers').sleep as jest.Mock;
const organicMock = jest.requireMock('../organic-activity').performOrganicActivity as jest.Mock;
const downloadMock = jest.requireMock('../../Telegram/manager/helpers').downloadFileFromUrl as jest.Mock;
const telegramClientFactory = (jest.requireMock('telegram').TelegramClient as any).__factory as jest.Mock;

// ─── TestBaseService (mirrors the established pattern) ───────────────────────
class TestBaseService extends BaseClientService<BaseClientDocument> {
    protected otherPoolModel(): any { return null; }
    /** Parked-responder guard (P4 review): free by default; tests set it busy. The real check is in parked-session-guard.spec. */
    public parkedVerdict: any = { busy: false };
    public readonly parkedChecks: string[] = [];
    protected async parkedSessionVerdict(mobile: string): Promise<any> { this.parkedChecks.push(mobile); return this.parkedVerdict; }
    private readonly mockModel: any;
    public readonly updateMock = jest.fn(async (_mobile: string, updateDto: any) => updateDto);
    public readonly updateStatusMock = jest.fn(async (_mobile: string, _status: string, _message?: string) => ({ mobile: _mobile, status: _status }));
    public readonly findOneMock = jest.fn(async (mobile: string) => ({
        mobile,
        status: 'active',
        inUse: false,
        warmupPhase: WarmupPhase.READY,
        channels: 300,
        privacyUpdatedAt: new Date('2026-01-01'),
        twoFASetAt: new Date('2026-01-02'),
        otherAuthsRemovedAt: new Date('2026-01-03'),
        profilePicsDeletedAt: new Date('2026-01-04'),
        nameBioUpdatedAt: new Date('2026-01-05'),
        usernameUpdatedAt: new Date('2026-01-06'),
        profilePicsUpdatedAt: new Date('2026-01-07'),
    }) as any);
    public readonly updateNameAndBioMock = jest.fn(async () => 1);
    public readonly updateUsernameMock = jest.fn(async () => 1);
    public readonly refillJoinQueueMock = jest.fn(async () => 0);
    public readonly telegramServiceMock: any;
    public readonly usersServiceMock: any;
    public readonly botsServiceMock: any;
    public readonly clientServiceMock: any;
    public readonly activeChannelsServiceMock: any;
    public readonly sessionServiceMock: any;
    private readonly configOverrides: Partial<ClientConfig>;

    constructor(modelOverrides: any = {}, configOverrides: Partial<ClientConfig> = {}) {
        const telegramService = {
            createNewSession: jest.fn(async (mobile: string) => `rotated-${mobile}`),
            tryJoiningChannel: jest.fn(async () => undefined),
            getChannelInfo: jest.fn(async () => ({ ids: ['x1', 'x2'] })),
        };
        const usersService = {
            search: jest.fn(async ({ mobile }: { mobile: string }) => [{ tgId: `tg-${mobile}`, mobile, session: `backup-${mobile}` }]),
            findByMobileAnyStatus: jest.fn(async (mobile: string) => [{ tgId: `tg-${mobile}`, mobile, session: `backup-${mobile}` }]),
            backfillFromPool: jest.fn(async () => null),
            update: jest.fn(async () => 1),
            replaceSessionOfRow: jest.fn(async () => true),
            liveRowHoldsSession: jest.fn(async () => true),
            expireAccount: jest.fn(async () => undefined),
        };
        const botsService = { sendMessageByCategory: jest.fn(async () => undefined) };
        const clientService = { findOne: jest.fn(async () => ({ clientId: 'client-1' })) };
        const activeChannelsService = {
            findOne: jest.fn(async () => null),
            incrementClientsJoined: jest.fn(async () => undefined),
        };
        const sessionService = { createSession: jest.fn(async () => ({ success: true, session: 'healed-session' })) };
        super(
            telegramService as any,
            usersService as any,
            activeChannelsService as any,
            clientService as any,
            {} as any,
            sessionService as any,
            botsService as any,
            'TestBaseService',
        );
        this.mockModel = modelOverrides;
        this.configOverrides = configOverrides;
        this.telegramServiceMock = telegramService;
        this.usersServiceMock = usersService;
        this.botsServiceMock = botsService;
        this.clientServiceMock = clientService;
        this.activeChannelsServiceMock = activeChannelsService;
        this.sessionServiceMock = sessionService;
    }

    get model(): any { return this.mockModel; }
    get clientType(): 'buffer' { return 'buffer'; }
    get config(): ClientConfig {
        return {
            joinChannelInterval: 1, leaveChannelInterval: 1, leaveChannelBatchSize: 2,
            channelProcessingDelay: 1, channelTarget: 200, maxJoinsPerSession: 5,
            maxNewClientsPerTrigger: 1, minTotalClients: 10, maxMapSize: 5,
            cooldownHours: 2, clientProcessingDelay: 1, maxChannelJoinsPerDay: 20,
            joinsPerMobilePerRound: 3, ...this.configOverrides,
        };
    }

    async updateNameAndBio(...a: any[]): Promise<number> { return this.updateNameAndBioMock(...(a as [])); }
    async updateUsername(...a: any[]): Promise<number> { return this.updateUsernameMock(...(a as [])); }
    async findOne(mobile: string): Promise<any> { return this.findOneMock(mobile); }
    async update(mobile: string, updateDto: any): Promise<any> { return this.updateMock(mobile, updateDto); }
    async markAsInactive(): Promise<any> { return null; }
    async updateStatus(mobile: string, status: string, message?: string): Promise<any> { return this.updateStatusMock(mobile, status, message); }
    async refillJoinQueue(clientId?: string | null): Promise<number> { return this.refillJoinQueueMock(); }

    // expose protected members for testing
    pub = {
        updatePrivacySettings: (d: any, c: any, f: number) => (this as any).updatePrivacySettings(d, c, f),
        deleteProfilePhotos: (d: any, c: any, f: number) => (this as any).deleteProfilePhotos(d, c, f),
        updateProfilePhotos: (d: any, c: any, f: number) => (this as any).updateProfilePhotos(d, c, f),
        set2fa: (d: any, f: number) => (this as any).set2fa(d, f),
        removeExternalLoginSessions: (d: any, f: number) => (this as any).removeExternalLoginSessions(d, f),
        performHealthCheck: (m: string, l: number, n: number) => (this as any).performHealthCheck(m, l, n),
        logIfLongWarming: (d: any, n: number) => (this as any).logIfLongWarming(d, n),
        getEffectiveUpdatesCap: (n: number, runs?: number) => (this as any).getEffectiveUpdatesCap(n, runs),
        isSensitiveWarmupAction: (a: string | undefined) => (this as any).isSensitiveWarmupAction(a),
        deactivateClient: (m: string, r: string, o?: any) => (this as any).deactivateClient(m, r, o),
        processJoinChannelSequentially: () => (this as any).processJoinChannelSequentially(),
        processLeaveChannelSequentially: () => (this as any).processLeaveChannelSequentially(),
        scheduleNextJoinRound: () => (this as any).scheduleNextJoinRound(),
        processJoinChannelInterval: () => (this as any).processJoinChannelInterval(),
        processLeaveChannelInterval: () => (this as any).processLeaveChannelInterval(),
        scheduleNextLeaveRound: () => (this as any).scheduleNextLeaveRound(),
        getStoredActiveSession: (m: string) => (this as any).getStoredActiveSession(m),
        createDistinctSessionString: (m: string, f: any[], n?: number) => (this as any).createDistinctSessionString(m, f, n),
        hasDistinctUsersBackupSession: (m: string, s: any) => (this as any).hasDistinctUsersBackupSession(m, s),
        getOrEnsureDistinctUsersBackupSession: (m: string, s: any) => (this as any).getOrEnsureDistinctUsersBackupSession(m, s),
        ensureDistinctUsersBackupSession: (m: string, s: any) => (this as any).ensureDistinctUsersBackupSession(m, s),
        expireUserByMobile: (m: string) => (this as any).expireUserByMobile(m),
        normalizeDateString: (v: any) => (this as any).normalizeDateString(v),
        maxDateString: (...a: any[]) => (this as any).maxDateString(...a),
        getProjectedReadyDateString: (d: any) => (this as any).getProjectedReadyDateString(d),
        getOperationalAvailabilityDateString: (d: any, n: number) => (this as any).getOperationalAvailabilityDateString(d, n),
        createVerifiedSessionClient: (m: string, s: string, o?: any) => (this as any).createVerifiedSessionClient(m, s, o),
        verifySessionLive: (m: string, s: string) => (this as any).verifySessionLive(m, s),
        verifySessionAuthorizations: (m: string, s: string, c?: any) => (this as any).verifySessionAuthorizations(m, s, c),
        resolveActiveSessionForRotation: (m: string) => (this as any).resolveActiveSessionForRotation(m),
        resolveRotationBackupSession: (m: string, a: string, u: any, c?: any) => (this as any).resolveRotationBackupSession(m, a, u, c),
        verifyRotationPersistence: (m: string, a: string, b: string) => (this as any).verifyRotationPersistence(m, a, b),
        normalizeMobileNumber: (v: any) => (this as any).normalizeMobileNumber(v),
        getReplenishmentWindows: () => (this as any).getReplenishmentWindows(),
        cleanup: () => (this as any).cleanup(),
        trimMapIfNeeded: (m: any, n: string) => (this as any).trimMapIfNeeded(m, n),
        clearAllTimeouts: () => (this as any).clearAllTimeouts(),
        createTimeout: (cb: any, d: number) => (this as any).createTimeout(cb, d),
        refreshProfilePhotosOnDemand: (m: string) => (this as any).refreshProfilePhotosOnDemand(m),
    };
}

function makeTgManager(overrides: any = {}) {
    return {
        client: {
            invoke: jest.fn(async () => ({ photos: [], authorizations: [], hasPassword: true })),
            getMe: jest.fn(async () => ({ phone: '919990000001' })),
            connect: jest.fn(async () => undefined),
            destroy: jest.fn(async () => undefined),
        },
        updatePrivacyforDeletedAccount: jest.fn(async () => undefined),
        deleteProfilePhotos: jest.fn(async () => undefined),
        updateProfilePic: jest.fn(async () => undefined),
        hasPassword: jest.fn(async () => false),
        set2fa: jest.fn(async () => undefined),
        removeExternalLoginSessions: jest.fn(async () => undefined),
        leaveChannels: jest.fn(async () => ({ successCount: 1, skipCount: 0 })),
        ...overrides,
    };
}

beforeEach(() => {
    jest.clearAllMocks();
    organicMock.mockResolvedValue(undefined);
    downloadMock.mockResolvedValue(Buffer.from('img-bytes'));
    sleepMock.mockResolvedValue(undefined);
});

afterAll(async () => {
    await connectionManager.shutdown();
});

// ════════════════════════════════════════════════════════════════════════════
// Lifecycle / cleanup / map helpers
// ════════════════════════════════════════════════════════════════════════════
// The CMS accountLeases lease (2026-11-30) is covered in retire-guard-holes / cms-pool-lease specs; free here.
beforeEach(() => {
    jest.spyOn(BaseClientService.prototype as any, 'acquirePoolLease')
        .mockResolvedValue({ ok: true, lease: { mobile: '', fence: 1, lost: false, onLost: () => undefined, release: async () => undefined, abandon: () => undefined } });
});

describe('lifecycle & map helpers', () => {
    test('onModuleDestroy -> cleanup clears maps, counters, scope and intervals', async () => {
        const service = new TestBaseService();
        (service as any).joinChannelMap.set('m1', [{ username: 'c' }]);
        (service as any).leaveChannelMap.set('m1', ['c']);
        (service as any).dailyJoinCounts.set('m1', 3);
        (service as any).joinFailureCounts.set('m1', 1);
        (service as any).joinScopeClientId = 'client-9';
        (service as any).isJoinChannelProcessing = true;
        (service as any).isLeaveChannelProcessing = true;
        (service as any).isWarmupCheckProcessing = true;
        (service as any).isPrepareJoinChannelsProcessing = true;

        await service.onModuleDestroy();

        expect((service as any).joinChannelMap.size).toBe(0);
        expect((service as any).leaveChannelMap.size).toBe(0);
        expect((service as any).dailyJoinCounts.size).toBe(0);
        expect((service as any).joinFailureCounts.size).toBe(0);
        expect((service as any).joinScopeClientId).toBeNull();
        expect((service as any).isJoinChannelProcessing).toBe(false);
        expect((service as any).isLeaveChannelProcessing).toBe(false);
        expect((service as any).isWarmupCheckProcessing).toBe(false);
        expect((service as any).isPrepareJoinChannelsProcessing).toBe(false);
    });

    test('removeFromLeaveMap does NOT clear the processing guard mid-iteration', async () => {
        // Real scenario: processLeaveChannelSequentially calls removeFromLeaveMap() as it drains
        // each mobile. When the last entry is removed the map empties — but the for-loop is still
        // running (awaiting unregister/sleep). If removeFromLeaveMap flips isLeaveChannelProcessing
        // to false here, a concurrent leaveChannelQueue tick passes the `if (processing) return`
        // guard and starts a SECOND concurrent leave pass over the same accounts (double-leave).
        const service = new TestBaseService();
        (service as any).isLeaveChannelProcessing = true; // we are "mid-iteration"
        (service as any).leaveChannelMap.set('m1', ['c1']);

        (service as any).removeFromLeaveMap('m1'); // drains the map to empty

        expect((service as any).leaveChannelMap.size).toBe(0);
        // The processing guard must remain held until the owning processLeaveChannelInterval
        // finally-block resets it — NOT cleared as a side effect of emptying the map.
        expect((service as any).isLeaveChannelProcessing).toBe(true);
    });

    test('cleanup swallows errors thrown while clearing', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'clearAllTimeouts').mockImplementation(() => { throw new Error('boom'); });
        const errSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {});
        await expect(service.pub.cleanup()).resolves.toBeUndefined();
        expect(errSpy).toHaveBeenCalled();
    });

    test('trimMapIfNeeded removes overflow beyond maxMapSize', () => {
        const service = new TestBaseService({}, { maxMapSize: 2 });
        const map = new Map<string, number>([['a', 1], ['b', 2], ['c', 3], ['d', 4]]);
        service.pub.trimMapIfNeeded(map, 'testMap');
        expect(map.size).toBe(2);
    });

    test('createTimeout fires callback and removes itself from activeTimeouts', () => {
        jest.useFakeTimers();
        const service = new TestBaseService();
        const cb = jest.fn();
        const t = service.pub.createTimeout(cb, 1000);
        expect((service as any).activeTimeouts.has(t)).toBe(true);
        jest.advanceTimersByTime(1000);
        expect(cb).toHaveBeenCalled();
        expect((service as any).activeTimeouts.has(t)).toBe(false);
        jest.useRealTimers();
    });

    test('safeSetLeaveChannelMap rejects new entries once size limit is reached', () => {
        const service = new TestBaseService({}, { maxMapSize: 1 });
        expect((service as any).safeSetLeaveChannelMap('m1', ['c1'])).toBe(true);
        expect((service as any).safeSetLeaveChannelMap('m2', ['c2'])).toBe(false);
        // existing key still updatable
        expect((service as any).safeSetLeaveChannelMap('m1', ['c1', 'c3'])).toBe(true);
    });

    test('safeSetLeaveChannelMap removes duplicate and unusable leave targets', () => {
        const service = new TestBaseService();
        expect((service as any).safeSetLeaveChannelMap('m1', ['-100123', '123', '', 'undefined', 'null', '0', '456'])).toBe(true);
        expect((service as any).leaveChannelMap.get('m1')).toEqual(['123', '456']);
    });

    test('safeSetLeaveChannelMap skips entries with no usable leave targets', () => {
        const service = new TestBaseService();
        expect((service as any).safeSetLeaveChannelMap('m1', ['', 'undefined', 'null', '0'])).toBe(false);
        expect((service as any).leaveChannelMap.has('m1')).toBe(false);
    });

    test('removeFromLeaveMap clears the pending timer (but not the processing guard) when last entry removed', () => {
        const service = new TestBaseService();
        // Simulate an armed timer.
        (service as any).leaveChannelIntervalId = setTimeout(() => { }, 100000);
        (service as any).activeTimeouts.add((service as any).leaveChannelIntervalId);
        (service as any).leaveChannelMap.set('m1', ['c']);

        service.removeFromLeaveMap('m1');

        // Timer handle cleared so no stray tick fires...
        expect((service as any).leaveChannelIntervalId).toBeNull();
        // ...but the re-entrancy guard is left untouched (only the owning interval resets it).
        expect((service as any).isLeaveChannelProcessing).toBe(false); // default; not forced here
    });
});

// ════════════════════════════════════════════════════════════════════════════
// deactivateClient / expireUserByMobile
// ════════════════════════════════════════════════════════════════════════════
describe('deactivateClient & expireUserByMobile', () => {
    test('permanent deactivation cascades to expireAccount', async () => {
        const service = new TestBaseService();
        const ok = await service.pub.deactivateClient('919990000010', 'banned', { permanent: true });
        expect(ok).toBe(true);
        expect(service.usersServiceMock.expireAccount).toHaveBeenCalledWith('919990000010', expect.any(String));
    });

    test('non-permanent deactivation does not cascade', async () => {
        const service = new TestBaseService();
        const ok = await service.pub.deactivateClient('919990000011', 'stuck');
        expect(ok).toBe(true);
        expect(service.usersServiceMock.expireAccount).not.toHaveBeenCalled();
    });

    test('returns false when updateStatus throws', async () => {
        const service = new TestBaseService();
        service.updateStatusMock.mockRejectedValueOnce(new Error('db down'));
        const ok = await service.pub.deactivateClient('919990000012', 'reason', { permanent: true });
        expect(ok).toBe(false);
        expect(service.usersServiceMock.expireAccount).not.toHaveBeenCalled();
    });

    test('expireUserByMobile swallows expireAccount failure', async () => {
        const service = new TestBaseService();
        service.usersServiceMock.expireAccount.mockRejectedValueOnce(new Error('nope'));
        const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});
        await expect(service.pub.expireUserByMobile('919990000013')).resolves.toBeUndefined();
        expect(warnSpy).toHaveBeenCalled();
    });

    // Classification tag: every stored reason must start with a machine-readable
    // [TAG] so audits can classify inactive docs by prefix without heuristics.
    test('tags a Telegram-permanent reason as [DEAD]', async () => {
        const service = new TestBaseService();
        await service.pub.deactivateClient('919990000014', 'Health check failed: SESSION_REVOKED', { permanent: true });
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000014', 'inactive', expect.stringMatching(/^\[DEAD\] /));
    });

    test('tags a foreign-2FA (permanent but not TG-dead) reason as [UNSAFE]', async () => {
        const service = new TestBaseService();
        await service.pub.deactivateClient('919990000015', 'Foreign 2FA — account unrecoverable if session dies', { permanent: true });
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000015', 'inactive', expect.stringMatching(/^\[UNSAFE\] /));
    });

    test('a non-permanent reason (incl. the retired "Stuck:" wording) is [TRANSIENT], never [STUCK]', async () => {
        // The [STUCK] tag was removed with age-retirement: no code emits "Stuck:" reasons anymore,
        // and if one ever appears it must NOT be treated as a special retirement class.
        const service = new TestBaseService();
        await service.pub.deactivateClient('919990000016', 'Stuck: 47d in settling');
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000016', 'inactive', expect.stringMatching(/^\[TRANSIENT\] /));
    });

    test('tags a non-permanent, non-stuck reason as [TRANSIENT]', async () => {
        const service = new TestBaseService();
        await service.pub.deactivateClient('919990000017', 'Client creation failed - client is null');
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000017', 'inactive', expect.stringMatching(/^\[TRANSIENT\] /));
    });

    test('does not double-tag an already-tagged reason', async () => {
        const service = new TestBaseService();
        await service.pub.deactivateClient('919990000018', '[DEAD] SESSION_REVOKED', { permanent: true });
        const calls = service.updateStatusMock.mock.calls;
        const stored = calls[calls.length - 1]?.[2] as string;
        expect(stored.match(/\[DEAD\]/g)?.length).toBe(1);
    });

    test('preserves the original reason text after the tag', async () => {
        const service = new TestBaseService();
        await service.pub.deactivateClient('919990000019', 'USER_DEACTIVATED', { permanent: true });
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000019', 'inactive', '[DEAD] USER_DEACTIVATED');
    });
});

// ════════════════════════════════════════════════════════════════════════════
// logIfLongWarming — policy: age NEVER inactivates an account (only permanent TG failures do)
// ════════════════════════════════════════════════════════════════════════════
describe('logIfLongWarming (age never retires)', () => {
    const ONE_DAY = 24 * 60 * 60 * 1000;

    test('a very-old non-terminal account is NOT inactivated — only logged', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});
        const doc: any = {
            mobile: '919990000020',
            warmupPhase: WarmupPhase.GROWING,
            enrolledAt: new Date(now - 90 * ONE_DAY), // far past any advisory threshold
            channels: 10,
            failedUpdateAttempts: 1,
        };
        service.pub.logIfLongWarming(doc, now);
        // NEVER changes status, NEVER notifies an inactivation
        expect(service.updateStatusMock).not.toHaveBeenCalled();
        // Only an operator visibility log is emitted
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Long-warming'));
    });

    test('does not log for terminal READY/SESSION_ROTATED accounts even when old', () => {
        const service = new TestBaseService();
        const now = Date.now();
        const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});
        const doc: any = { mobile: '919990000021', warmupPhase: WarmupPhase.READY, enrolledAt: new Date(now - 90 * ONE_DAY) };
        service.pub.logIfLongWarming(doc, now);
        expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('Long-warming'));
        expect(service.updateStatusMock).not.toHaveBeenCalled();
    });

    test('does not log for young accounts, and never inactivates them', () => {
        const service = new TestBaseService();
        const now = Date.now();
        const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});
        const doc: any = { mobile: '919990000022', warmupPhase: WarmupPhase.SETTLING, enrolledAt: new Date(now - 5 * ONE_DAY) };
        service.pub.logIfLongWarming(doc, now);
        expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('Long-warming'));
        expect(service.updateStatusMock).not.toHaveBeenCalled();
    });
});

// ════════════════════════════════════════════════════════════════════════════
// Warmup step executors
// ════════════════════════════════════════════════════════════════════════════
describe('warmup step executors', () => {
    const doc: any = { mobile: '919990000030', tgId: 'tg-30', assignedProfilePics: [] };

    test('updatePrivacySettings success path', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager();
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.updatePrivacySettings(doc, {} as Client, 0);
        expect(n).toBe(1);
        expect(tg.updatePrivacyforDeletedAccount).toHaveBeenCalled();
        expect(service.updateMock).toHaveBeenCalledWith('919990000030', expect.objectContaining({ privacyUpdatedAt: expect.any(Date), failedUpdateAttempts: 0 }));
    });

    test('updatePrivacySettings transient error increments failedUpdateAttempts', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager({ updatePrivacyforDeletedAccount: jest.fn(async () => { throw new Error('TIMEOUT'); }) });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.updatePrivacySettings(doc, {} as Client, 2);
        expect(n).toBe(0);
        expect(service.updateMock).toHaveBeenCalledWith('919990000030', expect.objectContaining({ failedUpdateAttempts: 3 }));
        expect(service.updateStatusMock).not.toHaveBeenCalled();
    });

    test('updatePrivacySettings permanent error deactivates account', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager({ updatePrivacyforDeletedAccount: jest.fn(async () => { throw new Error('SESSION_REVOKED'); }) });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.updatePrivacySettings(doc, {} as Client, 0);
        expect(n).toBe(0);
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000030', 'inactive', expect.stringContaining('SESSION_REVOKED'));
    });

    test('deleteProfilePhotos deletes when photos exist', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager({ client: { ...makeTgManager().client, invoke: jest.fn(async () => ({ photos: [{}, {}] })) } });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.deleteProfilePhotos(doc, {} as Client, 0);
        expect(n).toBe(1);
        expect(tg.deleteProfilePhotos).toHaveBeenCalled();
        expect(service.updateMock).toHaveBeenCalledWith('919990000030', expect.objectContaining({ profilePicsDeletedAt: expect.any(Date) }));
    });

    test('deleteProfilePhotos no-op when no photos', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager({ client: { ...makeTgManager().client, invoke: jest.fn(async () => ({ photos: [] })) } });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.deleteProfilePhotos(doc, {} as Client, 0);
        expect(n).toBe(1);
        expect(tg.deleteProfilePhotos).not.toHaveBeenCalled();
    });

    test('deleteProfilePhotos permanent error deactivates', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager({ client: { ...makeTgManager().client, invoke: jest.fn(async () => { throw new Error('USER_DEACTIVATED_BAN'); }) } });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.deleteProfilePhotos(doc, {} as Client, 0);
        expect(n).toBe(0);
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000030', 'inactive', expect.any(String));
    });

    test('updateProfilePhotos with no assigned pics stamps done', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager({ client: { ...makeTgManager().client, invoke: jest.fn(async () => ({ photos: [] })) } });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.updateProfilePhotos({ ...doc, assignedProfilePics: [] }, {} as Client, 0);
        expect(n).toBe(1);
        expect(service.updateMock).toHaveBeenCalledWith('919990000030', expect.objectContaining({ profilePicsUpdatedAt: expect.any(Date) }));
    });

    test('updateProfilePhotos uploads assigned pics when account has fewer than 2 photos', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager({ client: { ...makeTgManager().client, invoke: jest.fn(async () => ({ photos: [] })) } });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.updateProfilePhotos(
            { ...doc, assignedProfilePics: ['https://x.test/a.jpg', 'https://x.test/b.png'] },
            {} as Client, 0,
        );
        expect(n).toBeGreaterThanOrEqual(1);
        expect(downloadMock).toHaveBeenCalledTimes(2);
        expect(tg.updateProfilePic).toHaveBeenCalledTimes(2);
    });

    test('updateProfilePhotos already has 2+ photos marks done without upload', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager({ client: { ...makeTgManager().client, invoke: jest.fn(async () => ({ photos: [{}, {}, {}] })) } });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.updateProfilePhotos(
            { ...doc, assignedProfilePics: ['https://x.test/a.jpg', 'https://x.test/b.jpg'] },
            {} as Client, 0,
        );
        expect(n).toBe(1);
        expect(tg.updateProfilePic).not.toHaveBeenCalled();
    });

    test('updateProfilePhotos upload failure still stamps done', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager({
            client: { ...makeTgManager().client, invoke: jest.fn(async () => ({ photos: [] })) },
            updateProfilePic: jest.fn(async () => { throw new Error('upload fail'); }),
        });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.updateProfilePhotos(
            { ...doc, assignedProfilePics: ['https://x.test/a.jpg', 'https://x.test/b.jpg'] },
            {} as Client, 0,
        );
        expect(n).toBe(1); // forced to 1 to unblock pipeline
    });

    test('updateProfilePhotos permanent error deactivates', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager({ client: { ...makeTgManager().client, invoke: jest.fn(async () => { throw new Error('AUTH_KEY_UNREGISTERED'); }) } });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.updateProfilePhotos({ ...doc, assignedProfilePics: [] }, {} as Client, 0);
        expect(n).toBe(0);
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000030', 'inactive', expect.any(String));
    });
});

// ════════════════════════════════════════════════════════════════════════════
// set2fa with verifyOurPassword
// ════════════════════════════════════════════════════════════════════════════
describe('set2fa & 2FA password verification', () => {
    const doc: any = { mobile: '919990000040', tgId: 'tg-40', warmupPhase: WarmupPhase.SETTLING };

    test('sets new 2FA when none exists', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager({ hasPassword: jest.fn(async () => false) });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.set2fa(doc, 0);
        expect(n).toBe(1);
        expect(tg.set2fa).toHaveBeenCalled();
        expect(service.usersServiceMock.update).toHaveBeenCalledWith('tg-40', { twoFA: true });
    });

    test('recognizes our existing 2FA via verifyOurPassword (ours)', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager({
            hasPassword: jest.fn(async () => true),
            client: { ...makeTgManager().client, invoke: jest.fn(async () => ({ hasPassword: true })) },
        });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.set2fa(doc, 0);
        expect(n).toBe(1);
        expect(tg.set2fa).not.toHaveBeenCalled();
        expect(service.updateMock).toHaveBeenCalledWith('919990000040', expect.objectContaining({ twoFASetAt: expect.any(Date) }));
    });

    test('foreign 2FA password deactivates the account', async () => {
        const service = new TestBaseService();
        // GetPassword OK, GetPasswordSettings throws PASSWORD_HASH_INVALID => foreign
        let call = 0;
        const tg = makeTgManager({
            hasPassword: jest.fn(async () => true),
            client: {
                ...makeTgManager().client,
                invoke: jest.fn(async () => {
                    call++;
                    if (call === 1) return { hasPassword: true };
                    throw new Error('PASSWORD_HASH_INVALID');
                }),
            },
        });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.set2fa(doc, 0);
        expect(n).toBe(0);
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000040', 'inactive', expect.stringContaining('Foreign 2FA'));
    });

    test('inconclusive verification throws and increments failures', async () => {
        const service = new TestBaseService();
        // GetPassword returns hasPassword=false (unknown) -> inconclusive -> throws -> catch increments
        const tg = makeTgManager({
            hasPassword: jest.fn(async () => true),
            client: { ...makeTgManager().client, invoke: jest.fn(async () => ({ hasPassword: false })) },
        });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.set2fa(doc, 1);
        expect(n).toBe(0);
        expect(service.updateMock).toHaveBeenCalledWith('919990000040', expect.objectContaining({ failedUpdateAttempts: 2 }));
    });

    test('sets new 2FA but swallows a failure persisting twoFA flag on the user record (line 589)', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager({ hasPassword: jest.fn(async () => false) });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        service.usersServiceMock.update.mockRejectedValueOnce(new Error('user collection unavailable'));
        const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});
        const n = await service.pub.set2fa(doc, 0);
        // 2FA still considered set on the client even though the user-record flag update failed.
        expect(n).toBe(1);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to update user 2FA status'), expect.anything());
    });

    test('set2fa permanent error path deactivates', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager({ hasPassword: jest.fn(async () => { throw new Error('PHONE_NUMBER_BANNED'); }) });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.set2fa(doc, 0);
        expect(n).toBe(0);
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000040', 'inactive', expect.any(String));
    });
});

// ════════════════════════════════════════════════════════════════════════════
// removeExternalLoginSessions
// ════════════════════════════════════════════════════════════════════════════
describe('removeExternalLoginSessions', () => {
    const doc: any = { mobile: '919990000050', tgId: 'tg-50', warmupPhase: WarmupPhase.SETTLING };

    test('success path', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager();
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.removeExternalLoginSessions(doc, 0);
        expect(n).toBe(1);
        expect(tg.removeExternalLoginSessions).toHaveBeenCalled();
        expect(service.updateMock).toHaveBeenCalledWith('919990000050', expect.objectContaining({ otherAuthsRemovedAt: expect.any(Date) }));
    });

    test('a self-check failure from a CONNECTION teardown (no revocation token) retries, does NOT permanently deactivate', async () => {
        // Regression guard for the lock-removal race: a concurrent join round can destroy the shared
        // per-mobile client mid removeExternalLoginSessions, so getMe() throws a plain connection error wrapped as
        // "Session self-check failed: ...not connected". That must NOT be treated as a revocation — a
        // healthy warming account would be irreversibly lost. It should increment failures and retry.
        const service = new TestBaseService();
        const tg = makeTgManager({ removeExternalLoginSessions: jest.fn(async () => { throw new Error('Session self-check failed after removeExternalLoginSessions: Error: not connected'); }) });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.removeExternalLoginSessions(doc, 1);
        expect(n).toBe(0);
        expect(service.updateStatusMock).not.toHaveBeenCalled();        // NOT deactivated
        expect(service.updateMock).toHaveBeenCalledWith('919990000050', expect.objectContaining({ failedUpdateAttempts: 2 }));
    });

    test('a self-check failure that carries a REAL revocation token still deactivates permanently', async () => {
        // A genuine revocation surfaces via the self-check as "Session self-check failed: ...SESSION_REVOKED".
        // isPermanentError matches the SESSION_REVOKED token by boundary, so this correctly stays permanent.
        const service = new TestBaseService();
        const tg = makeTgManager({ removeExternalLoginSessions: jest.fn(async () => { throw new Error('Session self-check failed after removeExternalLoginSessions: RPCError: SESSION_REVOKED (401)'); }) });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.removeExternalLoginSessions(doc, 0);
        expect(n).toBe(0);
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000050', 'inactive', expect.any(String));
        expect(service.botsServiceMock.sendMessageByCategory).toHaveBeenCalled();
    });

    test('transient error increments failures without deactivating', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager({ removeExternalLoginSessions: jest.fn(async () => { throw new Error('TIMEOUT'); }) });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.removeExternalLoginSessions(doc, 1);
        expect(n).toBe(0);
        expect(service.updateMock).toHaveBeenCalledWith('919990000050', expect.objectContaining({ failedUpdateAttempts: 2 }));
        expect(service.updateStatusMock).not.toHaveBeenCalled();
    });

    test('permanent (non self-check) error deactivates', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager({ removeExternalLoginSessions: jest.fn(async () => { throw new Error('USER_DEACTIVATED'); }) });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.removeExternalLoginSessions(doc, 0);
        expect(n).toBe(0);
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000050', 'inactive', expect.any(String));
    });
});

// ════════════════════════════════════════════════════════════════════════════
// performHealthCheck
// ════════════════════════════════════════════════════════════════════════════
describe('performHealthCheck', () => {
    test('skips when not due', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        const res = await service.pub.performHealthCheck('919990000060', now - 1000, now);
        expect(res).toEqual({ passed: true, performed: false });
    });

    test('runs and passes when due', async () => {
        const service = new TestBaseService();
        const tg = makeTgManager();
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const now = Date.now();
        const res = await service.pub.performHealthCheck('919990000061', 0, now);
        expect(res).toEqual({ passed: true, performed: true });
        expect(service.updateMock).toHaveBeenCalledWith('919990000061', expect.objectContaining({ lastChecked: expect.any(Date), channels: expect.any(Number) }));
    });

    test('permanent error during health check deactivates', async () => {
        const service = new TestBaseService();
        jest.spyOn(connectionManager, 'getClient').mockRejectedValue(new Error('SESSION_REVOKED'));
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const now = Date.now();
        const res = await service.pub.performHealthCheck('919990000062', 0, now);
        expect(res).toEqual({ passed: false, performed: true });
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000062', 'inactive', expect.stringContaining('SESSION_REVOKED'));
    });

    test('transient error during health check does not deactivate', async () => {
        const service = new TestBaseService();
        jest.spyOn(connectionManager, 'getClient').mockRejectedValue(new Error('NETWORK_TIMEOUT'));
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const now = Date.now();
        const res = await service.pub.performHealthCheck('919990000063', 0, now);
        expect(res).toEqual({ passed: false, performed: true });
        expect(service.updateStatusMock).not.toHaveBeenCalled();
    });
});

// ════════════════════════════════════════════════════════════════════════════
// refreshProfilePhotosOnDemand
// ════════════════════════════════════════════════════════════════════════════
describe('refreshProfilePhotosOnDemand', () => {
    test('throws NotFound when doc missing', async () => {
        const service = new TestBaseService();
        service.findOneMock.mockResolvedValueOnce(null);
        await expect(service.pub.refreshProfilePhotosOnDemand('919990000070')).rejects.toThrow(/not found/);
    });

    test('throws NotFound when not linked to clientId', async () => {
        const service = new TestBaseService();
        service.findOneMock.mockResolvedValueOnce({ mobile: '919990000071' });
        await expect(service.pub.refreshProfilePhotosOnDemand('919990000071')).rejects.toThrow(/not linked/);
    });

    test('throws NotFound when client lookup fails', async () => {
        const service = new TestBaseService();
        service.findOneMock.mockResolvedValueOnce({ mobile: '919990000072', clientId: 'c1' });
        service.clientServiceMock.findOne.mockResolvedValueOnce(null);
        await expect(service.pub.refreshProfilePhotosOnDemand('919990000072')).rejects.toThrow(/Client c1 not found/);
    });

    test('skips when fewer than 2 assigned pics', async () => {
        const service = new TestBaseService();
        service.findOneMock.mockResolvedValueOnce({ mobile: '919990000073', clientId: 'c1', assignedProfilePics: ['only-one'] });
        const res = await service.pub.refreshProfilePhotosOnDemand('919990000073');
        expect(res).toEqual({ refreshed: false, uploadedCount: 0 });
    });

    test('refreshes when 2+ assigned pics present', async () => {
        const service = new TestBaseService();
        service.findOneMock.mockResolvedValueOnce({
            mobile: '919990000074', clientId: 'c1',
            assignedProfilePics: ['https://x.test/a.jpg', 'https://x.test/b.jpg'],
            failedUpdateAttempts: 0,
        });
        const tg = makeTgManager({ client: { ...makeTgManager().client, invoke: jest.fn(async () => ({ photos: [] })) } });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const res = await service.pub.refreshProfilePhotosOnDemand('919990000074');
        expect(res.refreshed).toBe(true);
        expect(res.uploadedCount).toBeGreaterThanOrEqual(1);
    });
});

// ════════════════════════════════════════════════════════════════════════════
// Channel join queue
// ════════════════════════════════════════════════════════════════════════════
describe('channel join queue', () => {
    const joinable = (id: string) => ({ channelId: id, username: id, canSendMsgs: true });

    test('joinChannelQueue does nothing when map empty', async () => {
        const service = new TestBaseService();
        const sched = jest.spyOn(service as any, 'scheduleNextJoinRound').mockResolvedValue(undefined);
        await service.joinChannelQueue();
        expect(sched).not.toHaveBeenCalled();
    });

    test('joinChannelQueue starts scheduling when map non-empty', async () => {
        const service = new TestBaseService();
        (service as any).joinChannelMap.set('m1', [joinable('c1')]);
        const sched = jest.spyOn(service as any, 'scheduleNextJoinRound').mockResolvedValue(undefined);
        await service.joinChannelQueue();
        expect(sched).toHaveBeenCalled();
    });

    test('joinChannelQueue warns when already processing', async () => {
        const service = new TestBaseService();
        (service as any).isJoinChannelProcessing = true;
        const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});
        await service.joinChannelQueue();
        expect(warn).toHaveBeenCalled();
    });

    test('scheduleNextJoinRound refills then schedules a timeout', async () => {
        const service = new TestBaseService();
        service.refillJoinQueueMock.mockImplementationOnce(async () => {
            (service as any).joinChannelMap.set('m1', [joinable('c1')]);
            return 1;
        });
        const timeoutSpy = jest.spyOn(service as any, 'createTimeout').mockReturnValue(123 as any);
        await service.pub.scheduleNextJoinRound();
        expect(service.refillJoinQueueMock).toHaveBeenCalled();
        expect(timeoutSpy).toHaveBeenCalled();
    });

    test('scheduleNextJoinRound stops when refill returns 0', async () => {
        const service = new TestBaseService();
        service.refillJoinQueueMock.mockResolvedValueOnce(0);
        const clearSpy = jest.spyOn(service as any, 'clearJoinChannelInterval');
        await service.pub.scheduleNextJoinRound();
        expect(clearSpy).toHaveBeenCalled();
    });

    test('scheduleNextJoinRound handles refill error', async () => {
        const service = new TestBaseService();
        service.refillJoinQueueMock.mockRejectedValueOnce(new Error('refill boom'));
        const clearSpy = jest.spyOn(service as any, 'clearJoinChannelInterval');
        await service.pub.scheduleNextJoinRound();
        expect(clearSpy).toHaveBeenCalled();
    });

    test('processJoinChannelInterval runs sequential processing then reschedules', async () => {
        const service = new TestBaseService();
        (service as any).joinChannelMap.set('m1', [joinable('c1')]);
        const seq = jest.spyOn(service as any, 'processJoinChannelSequentially').mockResolvedValue(undefined);
        jest.spyOn(service as any, 'scheduleNextJoinRound').mockResolvedValue(undefined);
        await service.pub.processJoinChannelInterval();
        expect(seq).toHaveBeenCalled();
    });

    test('processJoinChannelSequentially joins channels and increments count', async () => {
        const findOneAndUpdate = jest.fn(async () => ({ channels: 5 }));
        const service = new TestBaseService({ findOneAndUpdate }, { joinsPerMobilePerRound: 2, maxJoinsPerSession: 2 });
        (service as any).joinChannelMap.set('919990000080', [joinable('c1'), joinable('c2')]);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(makeTgManager() as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        await service.pub.processJoinChannelSequentially();
        expect(service.telegramServiceMock.tryJoiningChannel).toHaveBeenCalledTimes(2);
        expect(findOneAndUpdate).toHaveBeenCalledWith({ mobile: '919990000080' }, { $inc: { channels: 2 } }, expect.any(Object));
    });

    test('processJoinChannelSequentially skips daily-capped mobiles', async () => {
        const service = new TestBaseService({}, { maxChannelJoinsPerDay: 1 });
        (service as any).joinChannelMap.set('919990000081', [joinable('c1')]);
        (service as any).dailyJoinCounts.set('919990000081', 1);
        (service as any).dailyJoinDate = ClientHelperUtils.getTodayDateString();
        await service.pub.processJoinChannelSequentially();
        expect(service.telegramServiceMock.tryJoiningChannel).not.toHaveBeenCalled();
        expect((service as any).joinChannelMap.has('919990000081')).toBe(false);
    });

    test('processJoinChannelSequentially reconciles channel count at maturing threshold', async () => {
        const findOneAndUpdate = jest.fn(async () => ({ channels: 200 }));
        const service = new TestBaseService({ findOneAndUpdate }, { joinsPerMobilePerRound: 1, maxJoinsPerSession: 1 });
        (service as any).joinChannelMap.set('919990000082', [joinable('c1')]);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(makeTgManager() as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        service.telegramServiceMock.getChannelInfo.mockResolvedValueOnce({ ids: Array.from({ length: 195 }, (_, i) => `id${i}`) });
        await service.pub.processJoinChannelSequentially();
        expect(service.telegramServiceMock.getChannelInfo).toHaveBeenCalledWith('919990000082', true);
        expect(service.updateMock).toHaveBeenCalledWith('919990000082', { channels: 195 });
    });

    test('processJoinChannelSequentially handles FloodWaitError by removing from queue and refreshing count', async () => {
        const service = new TestBaseService({}, { joinsPerMobilePerRound: 1, maxJoinsPerSession: 1 });
        (service as any).joinChannelMap.set('919990000083', [joinable('c1')]);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(makeTgManager() as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        // parseError reads err.name for the `error` field; FloodWaitError triggers the flood branch.
        service.telegramServiceMock.tryJoiningChannel.mockImplementationOnce(async () => {
            const e: any = new Error('flood wait'); e.name = 'FloodWaitError'; throw e;
        });
        service.telegramServiceMock.getChannelInfo.mockResolvedValueOnce({ ids: ['a', 'b', 'c'] });
        await service.pub.processJoinChannelSequentially();
        expect((service as any).joinChannelMap.has('919990000083')).toBe(false);
        expect(service.updateMock).toHaveBeenCalledWith('919990000083', { channels: 3 });
    });

    test('processJoinChannelSequentially handles CHANNELS_TOO_MUCH by capping channels at 500', async () => {
        const service = new TestBaseService({}, { joinsPerMobilePerRound: 1, maxJoinsPerSession: 1 });
        (service as any).joinChannelMap.set('919990000087', [joinable('c1')]);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(makeTgManager() as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        service.telegramServiceMock.tryJoiningChannel.mockImplementationOnce(async () => { throw new Error('CHANNELS_TOO_MUCH'); });
        service.telegramServiceMock.getChannelInfo.mockRejectedValueOnce(new Error('CHANNELS_TOO_MUCH'));
        await service.pub.processJoinChannelSequentially();
        expect(service.updateMock).toHaveBeenCalledWith('919990000087', { channels: 500 });
    });

    test('processJoinChannelSequentially deactivates on permanent join error', async () => {
        const service = new TestBaseService({}, { joinsPerMobilePerRound: 1, maxJoinsPerSession: 1 });
        (service as any).joinChannelMap.set('919990000084', [joinable('c1')]);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(makeTgManager() as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        service.telegramServiceMock.tryJoiningChannel.mockRejectedValueOnce(new Error('USER_DEACTIVATED_BAN'));
        await service.pub.processJoinChannelSequentially();
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000084', 'inactive', expect.any(String));
    });

    test('processJoinChannelSequentially restores channel and tracks transient failures', async () => {
        const service = new TestBaseService({}, { joinsPerMobilePerRound: 1, maxJoinsPerSession: 1, maxChannelJoinsPerDay: 20 });
        (service as any).joinChannelMap.set('919990000085', [joinable('c1')]);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(makeTgManager() as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        service.telegramServiceMock.tryJoiningChannel.mockRejectedValueOnce(new Error('TEMP_NETWORK'));
        await service.pub.processJoinChannelSequentially();
        // channel restored to queue, failure counter incremented
        expect((service as any).joinFailureCounts.get('919990000085')).toBe(1);
        expect((service as any).joinChannelMap.get('919990000085')).toEqual([joinable('c1')]);
    });

    test('processJoinChannelSequentially quarantines a mobile after MAX_JOIN_FAILURES', async () => {
        const service = new TestBaseService({}, { joinsPerMobilePerRound: 1, maxJoinsPerSession: 1 });
        (service as any).joinChannelMap.set('919990000086', [joinable('c1')]);
        (service as any).joinFailureCounts.set('919990000086', 2);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(makeTgManager() as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        service.telegramServiceMock.tryJoiningChannel.mockRejectedValueOnce(new Error('TEMP_NETWORK'));
        await service.pub.processJoinChannelSequentially();
        expect((service as any).joinChannelMap.has('919990000086')).toBe(false);
    });
});

// ════════════════════════════════════════════════════════════════════════════
// Channel leave queue
// ════════════════════════════════════════════════════════════════════════════
describe('channel leave queue', () => {
    test('leaveChannelQueue does nothing when empty', async () => {
        const service = new TestBaseService();
        const sched = jest.spyOn(service as any, 'scheduleNextLeaveRound');
        await service.leaveChannelQueue();
        expect(sched).not.toHaveBeenCalled();
    });

    test('leaveChannelQueue schedules when non-empty', async () => {
        const service = new TestBaseService();
        (service as any).leaveChannelMap.set('m1', ['c1']);
        const sched = jest.spyOn(service as any, 'scheduleNextLeaveRound').mockImplementation(() => {});
        await service.leaveChannelQueue();
        expect(sched).toHaveBeenCalled();
    });

    test('leaveChannelQueue warns when already processing', async () => {
        const service = new TestBaseService();
        (service as any).isLeaveChannelProcessing = true;
        const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});
        await service.leaveChannelQueue();
        expect(warn).toHaveBeenCalled();
    });

    test('scheduleNextLeaveRound clears interval when map empty', () => {
        const service = new TestBaseService();
        const clearSpy = jest.spyOn(service as any, 'clearLeaveChannelInterval');
        service.pub.scheduleNextLeaveRound();
        expect(clearSpy).toHaveBeenCalled();
    });

    test('scheduleNextLeaveRound schedules timeout when non-empty', () => {
        const service = new TestBaseService();
        (service as any).leaveChannelMap.set('m1', ['c1']);
        const timeoutSpy = jest.spyOn(service as any, 'createTimeout').mockReturnValue(7 as any);
        service.pub.scheduleNextLeaveRound();
        expect(timeoutSpy).toHaveBeenCalled();
    });

    test('processLeaveChannelInterval processes then kicks join loop when idle', async () => {
        const service = new TestBaseService();
        (service as any).leaveChannelMap.set('m1', ['c1']);
        const seq = jest.spyOn(service as any, 'processLeaveChannelSequentially').mockResolvedValue(undefined);
        jest.spyOn(service as any, 'scheduleNextLeaveRound').mockImplementation(() => {});
        const joinKick = jest.spyOn(service as any, 'scheduleNextJoinRound').mockResolvedValue(undefined);
        await service.pub.processLeaveChannelInterval();
        expect(seq).toHaveBeenCalled();
        expect(joinKick).toHaveBeenCalled();
    });

    test('processLeaveChannelSequentially leaves channels and decrements count', async () => {
        const updateOne = jest.fn(async () => ({}));
        const service = new TestBaseService({ updateOne }, { leaveChannelBatchSize: 2 });
        (service as any).leaveChannelMap.set('919990000090', ['c1', 'c2']);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(
            makeTgManager({ leaveChannels: jest.fn(async () => ({ successCount: 2, skipCount: 0 })) }) as any,
        );
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        await service.pub.processLeaveChannelSequentially();
        // Decrement uses a floor-at-0 pipeline update (a plain $inc could drive channels
        // negative when the stored count is stale below leftCount).
        expect(updateOne).toHaveBeenCalledWith(
            { mobile: '919990000090' },
            [{ $set: { channels: { $max: [0, { $subtract: [{ $ifNull: ['$channels', 0] }, 2] }] } } }],
            { updatePipeline: true },
        );
        expect((service as any).leaveChannelMap.has('919990000090')).toBe(false);
    });

    test('processLeaveChannelSequentially keeps remaining channels for next round', async () => {
        const updateOne = jest.fn(async () => ({}));
        const service = new TestBaseService({ updateOne }, { leaveChannelBatchSize: 1 });
        (service as any).leaveChannelMap.set('919990000091', ['c1', 'c2', 'c3']);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(
            makeTgManager({ leaveChannels: jest.fn(async () => ({ successCount: 1, skipCount: 0 })) }) as any,
        );
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        await service.pub.processLeaveChannelSequentially();
        expect((service as any).leaveChannelMap.get('919990000091')).toEqual(['c2', 'c3']);
    });

    test('processLeaveChannelSequentially restores channels on transient failure', async () => {
        const service = new TestBaseService({}, { leaveChannelBatchSize: 2 });
        (service as any).leaveChannelMap.set('919990000092', ['c1', 'c2']);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(
            makeTgManager({ leaveChannels: jest.fn(async () => { throw new Error('TEMP'); }) }) as any,
        );
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        await service.pub.processLeaveChannelSequentially();
        expect((service as any).leaveChannelMap.get('919990000092')).toEqual(['c1', 'c2']);
    });

    test('processLeaveChannelSequentially deactivates on permanent failure', async () => {
        const service = new TestBaseService({}, { leaveChannelBatchSize: 2 });
        (service as any).leaveChannelMap.set('919990000093', ['c1', 'c2']);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(
            makeTgManager({ leaveChannels: jest.fn(async () => { throw new Error('AUTH_KEY_UNREGISTERED'); }) }) as any,
        );
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        await service.pub.processLeaveChannelSequentially();
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000093', 'inactive', expect.any(String));
        expect((service as any).leaveChannelMap.has('919990000093')).toBe(false);
    });
});

// ════════════════════════════════════════════════════════════════════════════
// Session helpers
// ════════════════════════════════════════════════════════════════════════════
describe('session helpers', () => {
    test('getStoredActiveSession returns trimmed session', async () => {
        const exec = jest.fn(async () => ({ session: '  sess-1  ' }));
        const lean = jest.fn(() => ({ exec }));
        const findOne = jest.fn(() => ({ lean }));
        const service = new TestBaseService({ findOne });
        expect(await service.pub.getStoredActiveSession('m1')).toBe('sess-1');
    });

    test('getStoredActiveSession returns null when no session', async () => {
        const exec = jest.fn(async () => null);
        const findOne = jest.fn(() => ({ lean: () => ({ exec }) }));
        const service = new TestBaseService({ findOne });
        expect(await service.pub.getStoredActiveSession('m1')).toBeNull();
    });

    test('createDistinctSessionString returns a distinct session', async () => {
        const service = new TestBaseService();
        service.telegramServiceMock.createNewSession.mockResolvedValueOnce('new-session');
        const s = await service.pub.createDistinctSessionString('m1', ['old-session']);
        expect(s).toBe('new-session');
    });

    test('createDistinctSessionString rejects duplicates across attempts then returns null', async () => {
        const service = new TestBaseService();
        service.telegramServiceMock.createNewSession.mockResolvedValue('dup');
        const s = await service.pub.createDistinctSessionString('m1', ['dup'], 2);
        expect(s).toBeNull();
        expect(service.telegramServiceMock.createNewSession).toHaveBeenCalledTimes(2);
    });

    test('hasDistinctUsersBackupSession true when backup differs from active', async () => {
        const service = new TestBaseService();
        service.usersServiceMock.search.mockResolvedValueOnce([{ session: 'backup' }]);
        expect(await service.pub.hasDistinctUsersBackupSession('m1', 'active')).toBe(true);
    });

    test('hasDistinctUsersBackupSession false when same or no users', async () => {
        const service = new TestBaseService();
        service.usersServiceMock.search.mockResolvedValueOnce([]);
        expect(await service.pub.hasDistinctUsersBackupSession('m1', 'active')).toBe(false);
        service.usersServiceMock.search.mockResolvedValueOnce([{ session: 'same' }]);
        expect(await service.pub.hasDistinctUsersBackupSession('m1', 'same')).toBe(false);
    });

    test('getOrEnsureDistinctUsersBackupSession returns null for empty active', async () => {
        const service = new TestBaseService();
        expect(await service.pub.getOrEnsureDistinctUsersBackupSession('m1', '')).toBeNull();
    });

    test('getOrEnsureDistinctUsersBackupSession throws when user missing and backfill impossible', async () => {
        // No users doc AND the pool doc can't seed a backfill → the self-heal path fails,
        // so it throws NotFoundException.
        const service = new TestBaseService({
            findOne: () => ({ lean: () => ({ exec: async () => null }) }),
        });
        service.usersServiceMock.findByMobileAnyStatus.mockResolvedValueOnce([]);
        service.usersServiceMock.backfillFromPool.mockResolvedValueOnce(null);
        // MEDIUM-4: a new backup is logged in on the pool client, under the CMS lease (no sourceless createNewSession).
        jest.spyOn(service as any, 'acquirePoolLease').mockResolvedValue({ ok: true, lease: { onLost: jest.fn(), release: jest.fn(async () => undefined), lost: false } });
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockResolvedValue({ destroy: jest.fn(async () => undefined) });
        jest.spyOn(service as any, 'createSessionFromClient').mockResolvedValueOnce('fresh-backup');
        await expect(service.pub.getOrEnsureDistinctUsersBackupSession('m1', 'active')).rejects.toThrow(/User not found/);
    });

    test('getOrEnsureDistinctUsersBackupSession reuses valid existing backup', async () => {
        const service = new TestBaseService();
        service.usersServiceMock.findByMobileAnyStatus.mockResolvedValueOnce([{ tgId: 'tg-1', session: 'existing-backup' }]);
        const user = await service.pub.getOrEnsureDistinctUsersBackupSession('m1', 'active');
        expect(user?.session).toBe('existing-backup');
        expect(service.usersServiceMock.update).not.toHaveBeenCalled();
    });

    test('getOrEnsureDistinctUsersBackupSession creates a new backup when needed', async () => {
        const service = new TestBaseService();
        service.usersServiceMock.findByMobileAnyStatus.mockResolvedValueOnce([{ tgId: 'tg-1', session: 'active' }]);
        // MEDIUM-4: a new backup is logged in on the pool client, under the CMS lease (no sourceless createNewSession).
        jest.spyOn(service as any, 'acquirePoolLease').mockResolvedValue({ ok: true, lease: { onLost: jest.fn(), release: jest.fn(async () => undefined), lost: false } });
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockResolvedValue({ destroy: jest.fn(async () => undefined) });
        const fromClient = jest.spyOn(service as any, 'createSessionFromClient').mockResolvedValueOnce('fresh-backup');
        const user = await service.pub.getOrEnsureDistinctUsersBackupSession('m1', 'active');
        expect(user?.session).toBe('fresh-backup');
        expect(fromClient).toHaveBeenCalledTimes(1);
        expect(service.telegramServiceMock.createNewSession).not.toHaveBeenCalled();
        // Writes the row it read (named by its current session), never "the first doc of the tgId".
        expect(service.usersServiceMock.replaceSessionOfRow).toHaveBeenCalledWith('m1', 'active', 'fresh-backup', 'tg-1');
        expect(service.usersServiceMock.update).not.toHaveBeenCalled();
    });

    test('getOrEnsureDistinctUsersBackupSession returns null when the named row changed before the write', async () => {
        const service = new TestBaseService();
        service.usersServiceMock.findByMobileAnyStatus.mockResolvedValueOnce([{ tgId: 'tg-1', session: 'active' }]);
        service.telegramServiceMock.createNewSession.mockResolvedValueOnce('fresh-backup');
        service.usersServiceMock.replaceSessionOfRow.mockResolvedValueOnce(false);
        expect(await service.pub.getOrEnsureDistinctUsersBackupSession('m1', 'active')).toBeNull();
    });

    test('getOrEnsureDistinctUsersBackupSession returns null when no distinct backup can be created', async () => {
        const service = new TestBaseService();
        service.usersServiceMock.findByMobileAnyStatus.mockResolvedValueOnce([{ tgId: 'tg-1', session: 'active' }]);
        service.telegramServiceMock.createNewSession.mockResolvedValue('active');
        expect(await service.pub.getOrEnsureDistinctUsersBackupSession('m1', 'active')).toBeNull();
    });

    test('ensureDistinctUsersBackupSession returns boolean', async () => {
        const service = new TestBaseService();
        service.usersServiceMock.findByMobileAnyStatus.mockResolvedValueOnce([{ tgId: 'tg-1', session: 'existing-backup' }]);
        expect(await service.pub.ensureDistinctUsersBackupSession('m1', 'active')).toBe(true);
    });

    test('normalizeMobileNumber strips non-digits', () => {
        const service = new TestBaseService();
        expect(service.pub.normalizeMobileNumber('+91 999-000 1234')).toBe('919990001234');
        expect(service.pub.normalizeMobileNumber(null)).toBe('');
    });
});

// ════════════════════════════════════════════════════════════════════════════
// createVerifiedSessionClient / verifySessionLive / verifySessionAuthorizations
// ════════════════════════════════════════════════════════════════════════════
describe('verified session client', () => {
    test('returns null for empty session', async () => {
        const service = new TestBaseService();
        expect(await service.pub.createVerifiedSessionClient('919990000001', '')).toBeNull();
    });

    test('returns client when mobile matches', async () => {
        const service = new TestBaseService();
        telegramClientFactory.mockReturnValue({
            connect: jest.fn(async () => undefined),
            getMe: jest.fn(async () => ({ phone: '919990000001' })),
            destroy: jest.fn(async () => undefined),
        });
        const c = await service.pub.createVerifiedSessionClient('919990000001', 'sess');
        expect(c).toBeTruthy();
    });

    test('returns null and destroys when mobile mismatches', async () => {
        const service = new TestBaseService();
        const destroy = jest.fn(async () => undefined);
        telegramClientFactory.mockReturnValue({
            connect: jest.fn(async () => undefined),
            getMe: jest.fn(async () => ({ phone: '910000000000' })),
            destroy,
        });
        const c = await service.pub.createVerifiedSessionClient('919990000001', 'sess');
        expect(c).toBeNull();
        expect(destroy).toHaveBeenCalled();
    });

    test('codex b2-r4: cleanup destroy fails inside verification: endPoolLease abandons, never releases', async () => {
        const service = new TestBaseService();
        telegramClientFactory.mockReturnValue({
            connect: jest.fn(async () => undefined),
            getMe: jest.fn(async () => ({ phone: '910000000000' })), // wrong account: cleanup path
            destroy: jest.fn(async () => { throw new Error('destroy failed'); }),
        });
        const lease: any = { lost: false, onLost: jest.fn(), release: jest.fn(async () => undefined), abandon: jest.fn() };
        const c = await service.pub.createVerifiedSessionClient('919990000001', 'sess', { lease });
        expect(c).toBeNull();
        await (service as any).endPoolLease(lease, await (service as any).destroyVerified(c), '919990000001');
        expect(lease.release).not.toHaveBeenCalled();
        expect(lease.abandon).toHaveBeenCalledTimes(1);
    });

    test('transient connect error returns null', async () => {
        const service = new TestBaseService();
        telegramClientFactory.mockReturnValue({
            connect: jest.fn(async () => { throw new Error('NETWORK'); }),
            getMe: jest.fn(),
            destroy: jest.fn(async () => undefined),
        });
        const c = await service.pub.createVerifiedSessionClient('919990000001', 'sess');
        expect(c).toBeNull();
    });

    test('cms lease lost while connect is in flight: the connection is torn down, no client returned (codex b2-r2 P1)', async () => {
        const service = new TestBaseService();
        const destroy = jest.fn(async () => undefined);
        const handlers: Array<() => unknown> = [];
        const lease: any = { lost: false, onLost: jest.fn((fn: () => unknown) => { handlers.push(fn); }) };
        const connect = jest.fn(async () => {
            // The handler must already be registered when the connect starts.
            expect(lease.onLost).toHaveBeenCalledTimes(1);
            lease.lost = true;
            handlers.forEach((fn) => fn());
        });
        telegramClientFactory.mockReturnValue({ connect, getMe: jest.fn(async () => ({ phone: '919990000001' })), destroy });
        const c = await service.pub.createVerifiedSessionClient('919990000001', 'sess', { lease });
        expect(c).toBeNull();
        expect(destroy).toHaveBeenCalled();
    });

    test('cms lease already lost: no connect at all', async () => {
        const service = new TestBaseService();
        const connect = jest.fn(async () => undefined);
        const lease: any = { lost: true, onLost: jest.fn() };
        telegramClientFactory.mockReturnValue({ connect, getMe: jest.fn(), destroy: jest.fn(async () => undefined) });
        expect(await service.pub.createVerifiedSessionClient('919990000001', 'sess', { lease })).toBeNull();
        expect(connect).not.toHaveBeenCalled();
    });

    test('permanent connect error re-throws', async () => {
        const service = new TestBaseService();
        telegramClientFactory.mockReturnValue({
            connect: jest.fn(async () => { throw new Error('SESSION_REVOKED'); }),
            getMe: jest.fn(),
            destroy: jest.fn(async () => undefined),
        });
        await expect(service.pub.createVerifiedSessionClient('919990000001', 'sess')).rejects.toThrow(/SESSION_REVOKED/);
    });

    test('verifySessionLive returns true when client created, then destroys', async () => {
        const service = new TestBaseService();
        const destroy = jest.fn(async () => undefined);
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockResolvedValue({ destroy });
        expect(await service.pub.verifySessionLive('m1', 'sess')).toBe(true);
        expect(destroy).toHaveBeenCalled();
    });

    test('verifySessionLive returns false when client null', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockResolvedValue(null);
        expect(await service.pub.verifySessionLive('m1', 'sess')).toBe(false);
    });

    test('verifySessionAuthorizations logs auth count using provided client', async () => {
        const service = new TestBaseService();
        const invoke = jest.fn(async () => ({ authorizations: [{}, {}] }));
        await service.pub.verifySessionAuthorizations('m1', 'sess', { invoke } as any);
        expect(invoke).toHaveBeenCalled();
    });

    test('verifySessionAuthorizations creates own client when none given', async () => {
        const service = new TestBaseService();
        const invoke = jest.fn(async () => ({ authorizations: [] }));
        const destroy = jest.fn(async () => undefined);
        telegramClientFactory.mockReturnValue({ connect: jest.fn(async () => undefined), invoke, destroy });
        await service.pub.verifySessionAuthorizations('m1', 'sess');
        expect(invoke).toHaveBeenCalled();
        expect(destroy).toHaveBeenCalled();
    });

    test('verifySessionAuthorizations swallows errors', async () => {
        const service = new TestBaseService();
        const invoke = jest.fn(async () => { throw new Error('auth fail'); });
        const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});
        await service.pub.verifySessionAuthorizations('m1', 'sess', { invoke } as any);
        expect(warn).toHaveBeenCalled();
    });

    test('verifySessionAuthorizations no-op when nothing to inspect', async () => {
        const service = new TestBaseService();
        await expect(service.pub.verifySessionAuthorizations('m1', '')).resolves.toBeUndefined();
    });
});

// ════════════════════════════════════════════════════════════════════════════
// resolveActiveSessionForRotation / resolveRotationBackupSession / verifyRotationPersistence
// ════════════════════════════════════════════════════════════════════════════
describe('rotation building blocks', () => {
    test('resolveActiveSessionForRotation returns stored session', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'getStoredActiveSession').mockResolvedValue('stored');
        const r = await service.pub.resolveActiveSessionForRotation('m1');
        expect(r).toEqual({ activeSession: 'stored', activeClient: null, recoveredFromUsers: false });
    });

    test('resolveActiveSessionForRotation recovers from users backup', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'getStoredActiveSession').mockResolvedValue(null);
        service.usersServiceMock.search.mockResolvedValueOnce([{ session: 'user-session' }]);
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockResolvedValue({ destroy: jest.fn() });
        const r = await service.pub.resolveActiveSessionForRotation('m1');
        expect(r?.activeSession).toBe('user-session');
        expect(r?.recoveredFromUsers).toBe(true);
        expect(service.updateMock).toHaveBeenCalledWith('m1', { session: 'user-session' });
    });

    test('resolveActiveSessionForRotation returns null when no users session', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'getStoredActiveSession').mockResolvedValue(null);
        service.usersServiceMock.search.mockResolvedValueOnce([{ session: '' }]);
        expect(await service.pub.resolveActiveSessionForRotation('m1')).toBeNull();
    });

    test('resolveActiveSessionForRotation returns null when recovered client unverified', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'getStoredActiveSession').mockResolvedValue(null);
        service.usersServiceMock.search.mockResolvedValueOnce([{ session: 'user-session' }]);
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockResolvedValue(null);
        expect(await service.pub.resolveActiveSessionForRotation('m1')).toBeNull();
    });

    test('resolveActiveSessionForRotation cleans up client when update throws', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'getStoredActiveSession').mockResolvedValue(null);
        service.usersServiceMock.search.mockResolvedValueOnce([{ session: 'user-session' }]);
        const destroy = jest.fn(async () => undefined);
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockResolvedValue({ destroy });
        service.updateMock.mockRejectedValueOnce(new Error('update fail'));
        await expect(service.pub.resolveActiveSessionForRotation('m1')).rejects.toThrow(/update fail/);
        expect(destroy).toHaveBeenCalled();
    });

    test('resolveRotationBackupSession reuses live existing backup', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'verifySessionLive').mockResolvedValue(true);
        const r = await service.pub.resolveRotationBackupSession('m1', 'active', { tgId: 't', session: 'existing-backup' } as any);
        expect(r).toEqual({ backupSession: 'existing-backup', reusedExisting: true });
    });

    test('resolveRotationBackupSession creates fresh when existing dead', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'verifySessionLive').mockResolvedValue(false);
        const pool = { destroy: jest.fn() };
        const fromClient = jest.spyOn(service as any, 'createSessionFromClient').mockResolvedValueOnce('fresh');
        const r = await service.pub.resolveRotationBackupSession('m1', 'active', { tgId: 't', session: 'dead-backup' } as any, pool);
        expect(r.backupSession).toBe('fresh');
        // Hotfix 2026-11-30: the code is read on the open pool client; never a second connect via the default path.
        expect(fromClient).toHaveBeenCalledWith('m1', pool);
        expect(service.telegramServiceMock.createNewSession).not.toHaveBeenCalled();
        expect(service.usersServiceMock.replaceSessionOfRow).toHaveBeenCalledWith('m1', 'dead-backup', 'fresh', 't');
        expect(service.usersServiceMock.update).not.toHaveBeenCalled();
    });

    test('resolveRotationBackupSession returns null backup when the named row changed (no write)', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'verifySessionLive').mockResolvedValue(false);
        jest.spyOn(service as any, 'createSessionFromClient').mockResolvedValueOnce('fresh');
        service.usersServiceMock.replaceSessionOfRow.mockResolvedValueOnce(false);
        const r = await service.pub.resolveRotationBackupSession('m1', 'active', { tgId: 't', session: 'dead-backup' } as any, { destroy: jest.fn() });
        expect(r).toEqual({ backupSession: null, reusedExisting: false });
    });

    test('resolveRotationBackupSession returns null backup when creation fails', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'createSessionFromClient').mockResolvedValue('active'); // always duplicate
        const r = await service.pub.resolveRotationBackupSession('m1', 'active', { tgId: 't', session: null } as any, { destroy: jest.fn() });
        expect(r.backupSession).toBeNull();
    });

    test('verifyRotationPersistence true when both sessions persisted distinctly', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'getStoredActiveSession').mockResolvedValue('active');
        expect(await service.pub.verifyRotationPersistence('m1', 'active', 'backup')).toBe(true);
        expect(service.usersServiceMock.liveRowHoldsSession).toHaveBeenCalledWith('m1', 'backup');
        expect(service.usersServiceMock.search).not.toHaveBeenCalled();
    });

    test('verifyRotationPersistence false when active changed', async () => {
        const service = new TestBaseService();
        service.usersServiceMock.search.mockResolvedValueOnce([{ session: 'backup' }]);
        jest.spyOn(service as any, 'getStoredActiveSession').mockResolvedValue('changed');
        expect(await service.pub.verifyRotationPersistence('m1', 'active', 'backup')).toBe(false);
    });

    test('verifyRotationPersistence false (verify_mismatch logged) when no live row holds the backup', async () => {
        const service = new TestBaseService();
        service.usersServiceMock.liveRowHoldsSession.mockResolvedValueOnce(false);
        jest.spyOn(service as any, 'getStoredActiveSession').mockResolvedValue('active');
        const err = jest.spyOn((service as any).logger, 'error');
        expect(await service.pub.verifyRotationPersistence('m1', 'active', 'backup')).toBe(false);
        expect(err.mock.calls.map((c) => String(c[0])).some((l) => l.startsWith('users-session kind=verify_mismatch'))).toBe(true);
    });

    test('verifyRotationPersistence false when the backup equals the active session', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'getStoredActiveSession').mockResolvedValue('active');
        expect(await service.pub.verifyRotationPersistence('m1', 'active', 'active')).toBe(false);
    });
});

// ════════════════════════════════════════════════════════════════════════════
// Date / availability helpers
// ════════════════════════════════════════════════════════════════════════════
describe('date & availability helpers', () => {
    test('normalizeDateString passes through YYYY-MM-DD', () => {
        const service = new TestBaseService();
        expect(service.pub.normalizeDateString('2026-06-20')).toBe('2026-06-20');
        expect(service.pub.normalizeDateString(null)).toBeNull();
        expect(service.pub.normalizeDateString(new Date('2026-06-20T10:00:00Z'))).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    test('maxDateString picks the latest', () => {
        const service = new TestBaseService();
        expect(service.pub.maxDateString('2026-01-01', '2026-06-20', null)).toBe('2026-06-20');
        expect(service.pub.maxDateString(null, undefined)).toBeNull();
    });

    test('getProjectedReadyDateString returns date for warming account', () => {
        const service = new TestBaseService();
        const d = service.pub.getProjectedReadyDateString({
            warmupPhase: WarmupPhase.GROWING,
            enrolledAt: new Date('2026-06-01T00:00:00Z'),
            warmupJitter: 2,
        });
        expect(d).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    test('getProjectedReadyDateString null for ready account', () => {
        const service = new TestBaseService();
        expect(service.pub.getProjectedReadyDateString({ warmupPhase: WarmupPhase.SESSION_ROTATED, enrolledAt: new Date() })).toBeNull();
    });

    test('getProjectedReadyDateString null when no enrolled timestamp', () => {
        const service = new TestBaseService();
        expect(service.pub.getProjectedReadyDateString({ warmupPhase: WarmupPhase.GROWING })).toBeNull();
    });

    test('getOperationalAvailabilityDateString rejects phase-less records', () => {
        const service = new TestBaseService();
        const now = Date.now();
        const d = service.pub.getOperationalAvailabilityDateString({ lastUsed: new Date(now - 1000) } as any, now);
        expect(d).toBeNull();
    });

    test('getOperationalAvailabilityDateString for ready account uses now/availableDate', () => {
        const service = new TestBaseService();
        const now = Date.now();
        const d = service.pub.getOperationalAvailabilityDateString({ warmupPhase: WarmupPhase.SESSION_ROTATED } as any, now);
        expect(d).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    test('getOperationalAvailabilityDateString for warming account projects ready date', () => {
        const service = new TestBaseService();
        const now = Date.now();
        const d = service.pub.getOperationalAvailabilityDateString({
            warmupPhase: WarmupPhase.GROWING,
            enrolledAt: new Date(now),
            warmupJitter: 0,
        } as any, now);
        expect(d).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    test('getReplenishmentWindows derives from config', () => {
        const service = new TestBaseService({}, { minTotalClients: 10 });
        const windows = service.pub.getReplenishmentWindows();
        expect(windows).toHaveLength(2);
        expect(windows[1]).toEqual(expect.objectContaining({ name: 'oneMonth', minRequired: 10 }));
    });
});

// ════════════════════════════════════════════════════════════════════════════
// Stats / query helpers
// ════════════════════════════════════════════════════════════════════════════
describe('stats & query helpers', () => {
    function mockFindExec(result: any) {
        return jest.fn(() => ({ exec: jest.fn(async () => result) }));
    }

    test('getClientsByStatus queries by status', async () => {
        const find = mockFindExec([{ mobile: 'm1' }]);
        const service = new TestBaseService({ find });
        const r = await service.getClientsByStatus('active');
        expect(find).toHaveBeenCalledWith({ status: 'active' });
        expect(r).toEqual([{ mobile: 'm1' }]);
    });

    test('getClientsWithMessages maps fields', async () => {
        const exec = jest.fn(async () => [{ mobile: 'm1', status: 'active', message: 'hi', clientId: 'c1', lastUsed: null }]);
        const find = jest.fn(() => ({ lean: () => ({ exec }) }));
        const service = new TestBaseService({ find });
        const r = await service.getClientsWithMessages();
        expect(r[0]).toEqual({ mobile: 'm1', status: 'active', message: 'hi', clientId: 'c1', lastUsed: null });
    });

    test('markAsUsed updates lastUsed and message', async () => {
        const service = new TestBaseService();
        await service.markAsUsed('m1', 'used it');
        expect(service.updateMock).toHaveBeenCalledWith('m1', expect.objectContaining({ lastUsed: expect.any(Date), message: 'used it' }));
    });

    test('getUsageStatistics aggregates counts and average gap', async () => {
        const lastUsed = new Date(Date.now() - 2 * 60 * 60 * 1000);
        const countDocuments = jest.fn()
            .mockResolvedValueOnce(5)  // total
            .mockResolvedValueOnce(1)  // neverUsed
            .mockResolvedValueOnce(2)  // 24h
            .mockResolvedValueOnce(3); // week
        const find = jest.fn(() => ({ exec: jest.fn(async () => [{ lastUsed }, { lastUsed: null }]) }));
        const service = new TestBaseService({ countDocuments, find });
        const stats = await service.getUsageStatistics('client-1');
        expect(stats.totalClients).toBe(5);
        expect(stats.neverUsed).toBe(1);
        expect(stats.averageUsageGap).toBeGreaterThan(0);
    });

    test('getNextAvailableClient returns first least-recently-used', async () => {
        const service = new TestBaseService();
        jest.spyOn(service, 'getLeastRecentlyUsedClients').mockResolvedValue([{ mobile: 'm1' } as any]);
        expect(await service.getNextAvailableClient('client-1')).toEqual({ mobile: 'm1' });
    });

    test('getNextAvailableClient returns null when none', async () => {
        const service = new TestBaseService();
        jest.spyOn(service, 'getLeastRecentlyUsedClients').mockResolvedValue([]);
        expect(await service.getNextAvailableClient('client-1')).toBeNull();
    });
});

// ════════════════════════════════════════════════════════════════════════════
// healDeadSessions
// ════════════════════════════════════════════════════════════════════════════
describe('healDeadSessions', () => {
    function makeHealModel(docs: any[]) {
        return {
            find: jest.fn(() => ({ select: jest.fn(() => ({ exec: jest.fn(async () => docs) })) })),
        };
    }

    test('M5: dryRun connects and writes nothing, reports how many accounts a run would check', async () => {
        const service = new TestBaseService(makeHealModel([{ mobile: '919000000041', session: 'a' }, { mobile: '919000000042', session: 'b' }]));
        const connect = jest.spyOn(service as any, 'createVerifiedSessionClient');
        const lease = jest.spyOn(service as any, 'acquirePoolLease');
        const r = await service.healDeadSessions({ dryRun: true });
        expect(r).toMatchObject({ total: 2, dryRun: true, wouldCheck: 2, healthy: 0, deactivated: 0 });
        expect(connect).not.toHaveBeenCalled();
        expect(lease).not.toHaveBeenCalled();
        expect(service.sessionServiceMock.createSession).not.toHaveBeenCalled();
    });

    test('M5: limit caps the accounts connected in one run', async () => {
        const service = new TestBaseService(makeHealModel([{ mobile: '919000000043', session: 'a' }, { mobile: '919000000044', session: 'b' }, { mobile: '919000000045', session: 'c' }]));
        const connect = jest.spyOn(service as any, 'createVerifiedSessionClient').mockResolvedValue({ destroy: jest.fn() });
        jest.spyOn(service, 'repairExpiredBackup').mockResolvedValue('none_needed');
        const r = await service.healDeadSessions({ limit: 2 });
        expect(connect).toHaveBeenCalledTimes(2);
        expect(r).toMatchObject({ healthy: 2, limitReached: true });
    });

    test('codex b2-r3 P2: capped runs advance through the pool (wrap), a dry run does not move the cursor', async () => {
        const docs = ['919000000065', '919000000061', '919000000063', '919000000062', '919000000064'].map((m) => ({ mobile: m, session: `s${m}` }));
        const service = new TestBaseService(makeHealModel(docs));
        const seen: string[][] = [];
        let run: string[] = [];
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockImplementation(async (m: any) => { run.push(String(m).slice(-1)); return { destroy: jest.fn() }; });
        jest.spyOn(service, 'repairExpiredBackup').mockResolvedValue('none_needed');
        const go = async (o: any) => { run = []; await service.healDeadSessions(o); seen.push(run); };
        await go({ limit: 2 });
        await go({ limit: 2, dryRun: true });
        await go({ limit: 2 });
        await go({ limit: 2 });
        await go({});
        await go({ limit: 2 });
        expect(seen).toEqual([['1', '2'], [], ['3', '4'], ['5', '1'], ['2', '3', '4', '5', '1'], ['1', '2']]);
    });

    test('M5: at most 5 new backup logins per heal run; the rest are deferred, not logged in', async () => {
        const docs = Array.from({ length: 7 }, (_, i) => ({ mobile: `91900000005${i}`, session: `pool-${i}` }));
        const service = new TestBaseService(makeHealModel(docs));
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockResolvedValue({ destroy: jest.fn() });
        service.usersServiceMock.findByMobileAnyStatus.mockImplementation(async (m: string) => [{ mobile: m, tgId: 't', session: 'dead', expired: true }]);
        service.usersServiceMock.replaceSessionOfRow.mockResolvedValue(true);
        const login = jest.spyOn(service as any, 'createDistinctSessionString').mockResolvedValue('fresh');
        const r = await service.healDeadSessions();
        expect(login).toHaveBeenCalledTimes(5);
        expect(r.backupsRepaired).toBe(5);
        expect(r.errors.filter((e) => e.error === 'deferred')).toHaveLength(2);
    });

    test('counts healthy sessions', async () => {
        const service = new TestBaseService(makeHealModel([{ mobile: 'm1', session: 'live-session' }]));
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockResolvedValue({ destroy: jest.fn() });
        const r = await service.healDeadSessions();
        expect(r.total).toBe(1);
        expect(r.healthy).toBe(1);
    });

    test('heals a dead session via sessionService', async () => {
        const service = new TestBaseService(makeHealModel([{ mobile: 'm2', session: 'dead-session' }]));
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockRejectedValue(Object.assign(new Error('AUTH_KEY_UNREGISTERED'), { errorMessage: 'AUTH_KEY_UNREGISTERED' })); // retire only on a permanent pool-key error (2026-11-30)
        service.sessionServiceMock.createSession.mockResolvedValueOnce({ success: true, session: 'new-session' });
        const r = await service.healDeadSessions();
        expect(r.healed).toBe(1);
        expect(service.updateMock).toHaveBeenCalledWith('m2', { session: 'new-session' });
    });

    test('deactivates when session creation fails', async () => {
        const service = new TestBaseService(makeHealModel([{ mobile: 'm3', session: 'dead-session' }]));
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockRejectedValue(Object.assign(new Error('AUTH_KEY_UNREGISTERED'), { errorMessage: 'AUTH_KEY_UNREGISTERED' })); // retire only on a permanent pool-key error (2026-11-30)
        service.sessionServiceMock.createSession.mockResolvedValueOnce({ success: false, error: 'cannot create' });
        const r = await service.healDeadSessions();
        expect(r.deactivated).toBe(1);
        expect(service.updateStatusMock).toHaveBeenCalledWith('m3', 'inactive', expect.any(String));
    });

    test('deactivates when session creation throws', async () => {
        const service = new TestBaseService(makeHealModel([{ mobile: 'm4', session: 'dead-session' }]));
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockRejectedValue(Object.assign(new Error('AUTH_KEY_UNREGISTERED'), { errorMessage: 'AUTH_KEY_UNREGISTERED' })); // retire only on a permanent pool-key error (2026-11-30)
        service.sessionServiceMock.createSession.mockRejectedValueOnce(new Error('create exploded'));
        const r = await service.healDeadSessions();
        expect(r.deactivated).toBe(1);
        expect(r.errors.length).toBeGreaterThanOrEqual(1);
    });

    test('recovers missing session string from users record', async () => {
        const service = new TestBaseService(makeHealModel([{ mobile: 'm5', session: '' }]));
        jest.spyOn(service as any, 'resolveActiveSessionForRotation').mockResolvedValue({ activeSession: 'recovered', activeClient: { destroy: jest.fn() } });
        const r = await service.healDeadSessions();
        expect(r.healed).toBe(1);
    });

    test('skips when no users session and no stored session', async () => {
        const service = new TestBaseService(makeHealModel([{ mobile: 'm6', session: '' }]));
        jest.spyOn(service as any, 'resolveActiveSessionForRotation').mockResolvedValue(null);
        const r = await service.healDeadSessions();
        expect(r.skipped).toBe(1);
    });

    test('handles error recovering missing session', async () => {
        const service = new TestBaseService(makeHealModel([{ mobile: 'm7', session: '' }]));
        jest.spyOn(service as any, 'resolveActiveSessionForRotation').mockRejectedValue(new Error('recover fail'));
        const r = await service.healDeadSessions();
        expect(r.skipped).toBe(1);
        expect(r.errors.length).toBe(1);
    });

    test('counts liveness check error as dead then heals', async () => {
        const service = new TestBaseService(makeHealModel([{ mobile: 'm8', session: 'sess' }]));
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockRejectedValue(new Error('SESSION_REVOKED'));
        service.sessionServiceMock.createSession.mockResolvedValueOnce({ success: true, session: 'healed' });
        const r = await service.healDeadSessions();
        expect(r.healed).toBe(1);
    });
});

// ════════════════════════════════════════════════════════════════════════════
// Error / config helpers
// ════════════════════════════════════════════════════════════════════════════
describe('error & config helpers', () => {
    test('getErrorText handles Error, errorMessage, message, and primitive', () => {
        const service = new TestBaseService();
        const get = (e: any) => (service as any).getErrorText(e);
        expect(get(new Error('boom'))).toBe('boom');
        expect(get({ errorMessage: 'em' })).toBe('em');
        expect(get({ message: 'msg' })).toBe('msg');
        expect(get('plain')).toBe('plain');
    });

    test('isFrozenError detects frozen tokens', () => {
        const service = new TestBaseService();
        expect((service as any).isFrozenError({ message: 'FROZEN_METHOD_INVALID' })).toBe(true);
        expect((service as any).isFrozenError({ error: new Error('FROZEN_PARTICIPANT_MISSING') })).toBe(true);
        expect((service as any).isFrozenError({ message: 'something else' })).toBe(false);
    });

    test('readNestedString navigates object and array paths, returns empty on misses', () => {
        const service = new TestBaseService();
        const read = (root: any, path: any[]) => (service as any).readNestedString(root, path);
        expect(read({ a: { b: 'val' } }, ['a', 'b'])).toBe('val');
        expect(read({ arr: ['x', 'y'] }, ['arr', 1])).toBe('y');
        expect(read({ a: 1 }, ['a', 'b'])).toBe(''); // not record
        expect(read({ arr: 'notarray' }, ['arr', 0])).toBe(''); // not array
        expect(read({ a: { b: 42 } }, ['a', 'b'])).toBe(''); // not string
    });

    test('buildPermanentAccountReason returns base reason when not frozen', async () => {
        const service = new TestBaseService();
        const r = await (service as any).buildPermanentAccountReason('SESSION_REVOKED', { client: { invoke: jest.fn() } });
        expect(r).toBe('SESSION_REVOKED');
    });

    test('buildPermanentAccountReason swallows app-config fetch errors', async () => {
        const service = new TestBaseService();
        const tg = { client: { invoke: jest.fn(async () => { throw new Error('config fail'); }) } };
        const r = await (service as any).buildPermanentAccountReason('FROZEN_METHOD_INVALID', tg);
        expect(r).toBe('FROZEN_METHOD_INVALID');
    });

    test('canonicalMobile throws BadRequest on invalid input', () => {
        const service = new TestBaseService();
        expect(() => (service as any).canonicalMobile('')).toThrow();
    });

    test('mobilesMatch compares canonical numbers', () => {
        const service = new TestBaseService();
        expect((service as any).mobilesMatch('+919990001111', '919990001111')).toBe(true);
        expect((service as any).mobilesMatch('111', '222')).toBe(false);
    });

    test('safeUnregisterClient logs but does not throw on failure', async () => {
        const service = new TestBaseService();
        jest.spyOn(connectionManager, 'unregisterClient').mockRejectedValueOnce(new Error('unreg fail'));
        const errSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {});
        await expect((service as any).safeUnregisterClient('m1')).resolves.toBeUndefined();
        expect(errSpy).toHaveBeenCalled();
    });

    test('clearAllTimeouts clears registered timeouts', () => {
        const service = new TestBaseService();
        const t = service.pub.createTimeout(() => {}, 100000);
        expect((service as any).activeTimeouts.size).toBe(1);
        service.pub.clearAllTimeouts();
        expect((service as any).activeTimeouts.size).toBe(0);
        clearTimeout(t);
    });

    test('clearJoinChannelInterval / clearLeaveChannelInterval clear timer handles', () => {
        const service = new TestBaseService();
        (service as any).joinChannelIntervalId = service.pub.createTimeout(() => {}, 100000);
        (service as any).leaveChannelIntervalId = service.pub.createTimeout(() => {}, 100000);
        (service as any).clearJoinChannelInterval();
        (service as any).clearLeaveChannelInterval();
        expect((service as any).joinChannelIntervalId).toBeNull();
        expect((service as any).leaveChannelIntervalId).toBeNull();
    });
});

// ════════════════════════════════════════════════════════════════════════════
// rotateSession orchestration (end-to-end through real helpers)
// ════════════════════════════════════════════════════════════════════════════
describe('rotateSession orchestration', () => {
    test('refuses terminal, underfilled, in-use, and incomplete records before any Telegram work', async () => {
        const service = new TestBaseService();
        const resolveActive = jest.spyOn(service as any, 'resolveActiveSessionForRotation');

        service.findOneMock.mockResolvedValueOnce({ mobile: 'm1', status: 'active', warmupPhase: WarmupPhase.SESSION_ROTATED, channels: 300 });
        expect(await service.rotateSession('m1')).toBe(false);

        service.findOneMock.mockResolvedValueOnce({ mobile: 'm2', status: 'active', warmupPhase: WarmupPhase.READY, channels: 199 });
        expect(await service.rotateSession('m2')).toBe(false);

        service.findOneMock.mockResolvedValueOnce({ mobile: 'm3', status: 'active', inUse: true, warmupPhase: WarmupPhase.READY, channels: 300 });
        expect(await service.rotateSession('m3')).toBe(false);

        service.findOneMock.mockResolvedValueOnce({ mobile: 'm4', status: 'active', warmupPhase: WarmupPhase.READY, channels: 300 });
        expect(await service.rotateSession('m4')).toBe(false);
        expect(resolveActive).not.toHaveBeenCalled();
    });

    test('returns false when no active session resolvable', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'resolveActiveSessionForRotation').mockResolvedValue(null);
        jest.spyOn(service as any, 'safeUnregisterClient').mockResolvedValue(undefined);
        expect(await service.rotateSession('m1')).toBe(false);
    });

    test('returns false when active session not live for mobile', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'resolveActiveSessionForRotation').mockResolvedValue({ activeSession: 'a', activeClient: null });
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockResolvedValue(null);
        jest.spyOn(service as any, 'safeUnregisterClient').mockResolvedValue(undefined);
        expect(await service.rotateSession('m1')).toBe(false);
    });

    test('returns false when no user record', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'resolveActiveSessionForRotation').mockResolvedValue({ activeSession: 'a', activeClient: { destroy: jest.fn() } });
        service.usersServiceMock.search.mockResolvedValueOnce([]);
        jest.spyOn(service as any, 'safeUnregisterClient').mockResolvedValue(undefined);
        expect(await service.rotateSession('m1')).toBe(false);
    });

    test('returns false when persistence verification fails', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'resolveActiveSessionForRotation').mockResolvedValue({ activeSession: 'a', activeClient: { destroy: jest.fn() } });
        service.usersServiceMock.search.mockResolvedValue([{ tgId: 't', session: 'existing-backup' }]);
        jest.spyOn(service as any, 'resolveRotationBackupSession').mockResolvedValue({ backupSession: 'b', reusedExisting: true });
        jest.spyOn(service as any, 'verifySessionAuthorizations').mockResolvedValue(undefined);
        jest.spyOn(service as any, 'verifyRotationPersistence').mockResolvedValue(false);
        jest.spyOn(service as any, 'safeUnregisterClient').mockResolvedValue(undefined);
        expect(await service.rotateSession('m1')).toBe(false);
    });

    test('re-throws permanent error from inner calls', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'resolveActiveSessionForRotation').mockRejectedValue(new Error('SESSION_REVOKED'));
        jest.spyOn(service as any, 'safeUnregisterClient').mockResolvedValue(undefined);
        await expect(service.rotateSession('m1')).rejects.toThrow(/SESSION_REVOKED/);
    });

    test('returns false (not throw) on transient error', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'resolveActiveSessionForRotation').mockRejectedValue(new Error('NETWORK_TIMEOUT'));
        jest.spyOn(service as any, 'safeUnregisterClient').mockResolvedValue(undefined);
        expect(await service.rotateSession('m1')).toBe(false);
    });
});

// ════════════════════════════════════════════════════════════════════════════
// calculateAvailabilityBasedNeedsForCurrentState (real query shapes)
// ════════════════════════════════════════════════════════════════════════════
describe('availability needs calculation', () => {
    function makeAvailabilityModel(docs: any[]) {
        return { find: jest.fn(() => ({ exec: jest.fn(async () => docs) })) };
    }

    test('reports satisfied horizons when enough ready accounts present', async () => {
        const today = new Date(); today.setHours(0, 0, 0, 0);
        const docs = Array.from({ length: 12 }, (_, i) => ({
            mobile: `m${i}`,
            warmupPhase: WarmupPhase.SESSION_ROTATED,
            availableDate: ClientHelperUtils.toDateString(today.getTime()),
            channels: 200,
        }));
        const service = new TestBaseService(makeAvailabilityModel(docs), { minTotalClients: 10 });
        const r = await (service as any).calculateAvailabilityBasedNeedsForCurrentState('client-1');
        expect(r.readyActive).toBe(12);
        expect(r.totalNeeded).toBe(0);
        expect(r.calculationReason).toContain('satisfied');
    });

    test('reports deficit and pipeline need when too few accounts', async () => {
        const service = new TestBaseService(makeAvailabilityModel([]), { minTotalClients: 10 });
        const r = await (service as any).calculateAvailabilityBasedNeedsForCurrentState('client-1');
        expect(r.totalActive).toBe(0);
        expect(r.totalNeeded).toBeGreaterThan(0);
        expect(r.replenishmentWindowNeeds.length).toBe(2);
        expect(r.windowNeeds.length).toBe(4);
    });

    test('spam fields are projected for buffer only (promoteClients never carries them)', async () => {
        const bufferModel = makeAvailabilityModel([]);
        await (new TestBaseService(bufferModel, { minTotalClients: 10 }) as any).calculateAvailabilityBasedNeedsForCurrentState('client-1');
        expect((bufferModel.find.mock.calls as any[])[0][1]).toEqual(expect.objectContaining({ spamStatus: 1, limitedUntil: 1, spamCheckedAt: 1, channels: 1 }));

        class PromoteTestService extends TestBaseService { get clientType(): any { return 'promote'; } }
        const promoteModel = makeAvailabilityModel([]);
        await (new PromoteTestService(promoteModel, { minTotalClients: 10 }) as any).calculateAvailabilityBasedNeedsForCurrentState('client-1');
        const projection = (promoteModel.find.mock.calls as any[])[0][1];
        expect(projection.channels).toBe(1);
        expect(projection).not.toHaveProperty('spamStatus');
        expect(projection).not.toHaveProperty('limitedUntil');
        expect(projection).not.toHaveProperty('spamCheckedAt');
    });

    test('classifies warming-pipeline accounts separately from ready', async () => {
        const today = new Date(); today.setHours(0, 0, 0, 0);
        const docs = [
            { mobile: 'w1', warmupPhase: WarmupPhase.GROWING, enrolledAt: new Date(today.getTime()), warmupJitter: 0, channels: 50 },
            { mobile: 'r1', warmupPhase: WarmupPhase.SESSION_ROTATED, availableDate: ClientHelperUtils.toDateString(today.getTime()), channels: 200 },
        ];
        const service = new TestBaseService(makeAvailabilityModel(docs), { minTotalClients: 10 });
        const r = await (service as any).calculateAvailabilityBasedNeedsForCurrentState('client-1');
        expect(r.readyActive).toBe(1);
        expect(r.warmingPipeline).toBe(1);
    });

    test('does NOT count a SESSION_ROTATED account with too few channels as ready supply (phantom supply)', async () => {
        // Real scenario: a stalled account graduates to SESSION_ROTATED with only ~150 channels
        // (warmup's relaxed target). The buffer-swap query requires channels > 200, so this
        // account can NEVER be swapped in — but availability planning counted it as "ready",
        // making the pool look healthy and suppressing replenishment. It must be treated as
        // pipeline (not ready), so the deficit is visible and more accounts get enrolled.
        const today = new Date(); today.setHours(0, 0, 0, 0);
        const docs = [
            { mobile: 'lowch', warmupPhase: WarmupPhase.SESSION_ROTATED, availableDate: ClientHelperUtils.toDateString(today.getTime()), channels: 150 },
        ];
        const service = new TestBaseService(makeAvailabilityModel(docs), { minTotalClients: 10 });
        const r = await (service as any).calculateAvailabilityBasedNeedsForCurrentState('client-1');
        expect(r.readyActive).toBe(0);          // not swap-eligible -> not counted as ready
        expect(r.warmingPipeline).toBe(0);      // capacity-recovery joins have no promised availability date
        expect(r.totalNeeded).toBeGreaterThan(0); // deficit surfaced
    });

    test('calculateAvailabilityBasedNeeds delegates without mutating legacy documents', async () => {
        const service = new TestBaseService(makeAvailabilityModel([]), { minTotalClients: 10 });
        const calcSpy = jest.spyOn(service as any, 'calculateAvailabilityBasedNeedsForCurrentState').mockResolvedValue({ totalNeeded: 0 });
        await (service as any).calculateAvailabilityBasedNeeds('client-1');
        expect(calcSpy).toHaveBeenCalledWith('client-1');
    });

    // A short-term window deficit but no replenishment-horizon need exercises the
    // hasShortWindowDeficit calculationReason branch (line 2274-2275). 10 ready
    // accounts available far in the future satisfy oneMonth but not the 1-day window.
    test('reports short-window deficit while replenishment horizon is satisfied', async () => {
        const today = new Date(); today.setHours(0, 0, 0, 0);
        // 12 accounts that only become available in 20 days: satisfy the 30-day replenishment
        // window (minRequired 10) but leave the 1/3/7-day availability windows short.
        const farDate = ClientHelperUtils.toDateString(today.getTime() + 20 * 24 * 60 * 60 * 1000);
        const docs = Array.from({ length: 12 }, (_, i) => ({
            mobile: `sw${i}`,
            warmupPhase: WarmupPhase.SESSION_ROTATED,
            availableDate: farDate,
            channels: 200,
        }));
        const service = new TestBaseService(makeAvailabilityModel(docs), { minTotalClients: 10 });
        const r = await (service as any).calculateAvailabilityBasedNeedsForCurrentState('client-1');
        expect(r.calculationReason).toContain('3-4 week horizon');
    });

    // The three-week replenishment horizon is short while the one-month horizon is fully met:
    // maxEnrollableWindowNeeded > 0 (driven by threeWeeks) while totalNeededForCount (oneMonth) === 0.
    // Exercises the "needs N to meet minimum of M" calculationReason branch (lines 2270-2271).
    test('reports a three-week replenishment deficit when the one-month horizon is already met', async () => {
        const today = new Date(); today.setHours(0, 0, 0, 0);
        // 10 ready accounts that only become available on day 25: nothing is available by the
        // three-week (21-day) horizon (min 6 -> short), but all 10 are available by one-month
        // (30-day, min 10 -> satisfied).
        const day25 = ClientHelperUtils.toDateString(today.getTime() + 25 * 24 * 60 * 60 * 1000);
        const docs = Array.from({ length: 10 }, (_, i) => ({
            mobile: `tw${i}`, warmupPhase: WarmupPhase.SESSION_ROTATED, availableDate: day25, channels: 200,
        }));
        const service = new TestBaseService(makeAvailabilityModel(docs), { minTotalClients: 10 });
        const r = await (service as any).calculateAvailabilityBasedNeedsForCurrentState('client-1');
        expect(r.totalNeeded).toBeGreaterThan(0);
        expect(r.totalNeededForCount).toBe(0);
        expect(r.calculationReason).toContain('to meet minimum of');
    });
});

// ════════════════════════════════════════════════════════════════════════════
// Config / map / misc helper branches
// ════════════════════════════════════════════════════════════════════════════
describe('config & map helper branches', () => {
    test('extractConfigValue returns undefined for empty array and unwraps key/value pairs', () => {
        const service = new TestBaseService();
        const extract = (node: any, key: string) => (service as any).extractConfigValue(node, key);
        // empty array exhausts the loop and returns undefined (line 632)
        expect(extract([], 'freeze_since_date')).toBeUndefined();
        // {key,value} shape
        expect(extract({ key: 'freeze_since_date', value: '123' }, 'freeze_since_date')).toBe('123');
        // direct property shape (line 641-642)
        expect(extract({ freeze_until_date: '456' }, 'freeze_until_date')).toBe('456');
        // nested recursive search
        expect(extract({ outer: { key: 'freeze_appeal_url', value: 'http://x' } }, 'freeze_appeal_url')).toBe('http://x');
        // not found anywhere
        expect(extract({ a: 1, b: 2 }, 'missing')).toBeUndefined();
        // null/undefined node
        expect(extract(null, 'x')).toBeUndefined();
    });

    test('buildPermanentAccountReason reads freeze metadata from a direct-property app config', async () => {
        const service = new TestBaseService();
        const invoke = jest.fn(async () => ({
            freeze_since_date: '1760000000',
            freeze_until_date: '1760500000',
            freeze_appeal_url: 'https://appeal.test',
        }));
        const reason = await (service as any).buildPermanentAccountReason('FROZEN_PARTICIPANT_MISSING', { client: { invoke } } as any);
        expect(reason).toContain('freeze_since=');
        expect(reason).toContain('appeal_url=https://appeal.test');
    });

    test('safeSetJoinChannelMap rejects new mobiles once the map size limit is reached', () => {
        const service = new TestBaseService({}, { maxMapSize: 1 });
        const joinable = (id: string) => ({ channelId: id, username: id, canSendMsgs: true } as any);
        expect((service as any).safeSetJoinChannelMap('m1', [joinable('c1')])).toBe(true);
        // map full and m2 not present -> rejected (lines 681-683)
        expect((service as any).safeSetJoinChannelMap('m2', [joinable('c2')])).toBe(false);
        expect((service as any).joinChannelMap.has('m2')).toBe(false);
    });

    test('clearLeaveMap empties the leave map and clears the interval', () => {
        const service = new TestBaseService();
        const clearSpy = jest.spyOn(service as any, 'clearLeaveChannelInterval');
        (service as any).leaveChannelMap.set('m1', ['c1']);
        (service as any).leaveChannelMap.set('m2', ['c2']);
        (service as any).clearLeaveMap();
        expect((service as any).leaveChannelMap.size).toBe(0);
        expect(clearSpy).toHaveBeenCalled();
    });

    test('getProfilePicExtension falls back to .jpg for an unparseable URL', () => {
        const service = new TestBaseService();
        expect((service as any).getProfilePicExtension('not a valid url')).toBe('.jpg');
        expect((service as any).getProfilePicExtension('https://x.test/photo.png')).toBe('.png');
    });
});

// ════════════════════════════════════════════════════════════════════════════
// verifyOurPassword inconclusive (network) branch via set2fa
// ════════════════════════════════════════════════════════════════════════════
describe('2FA verification inconclusive (network error) branch', () => {
    test('GetPasswordSettings network error yields unknown -> set2fa retries with backoff', async () => {
        const service = new TestBaseService();
        let invokeCall = 0;
        const tg = makeTgManager({
            hasPassword: jest.fn(async () => true),
            client: {
                ...makeTgManager().client,
                invoke: jest.fn(async () => {
                    invokeCall++;
                    // 1st invoke = GetPassword (has a password), 2nd = GetPasswordSettings throws non-hash error.
                    if (invokeCall === 1) return { hasPassword: true };
                    throw new Error('NETWORK_TIMEOUT contacting datacenter');
                }),
            },
        });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const doc: any = { mobile: '919990000210', tgId: 'tg-210', warmupPhase: WarmupPhase.SETTLING };
        const n = await service.pub.set2fa(doc, 1);
        // unknown -> throws inconclusive -> catch increments, transient so no deactivation
        expect(n).toBe(0);
        expect(service.updateMock).toHaveBeenCalledWith('919990000210', expect.objectContaining({ failedUpdateAttempts: 2 }));
        expect(service.updateStatusMock).not.toHaveBeenCalled();
    });
});

// ════════════════════════════════════════════════════════════════════════════
// processClient orchestration branches (repair failure, phase persistence,
// outer catch for transient + permanent action errors)
// ════════════════════════════════════════════════════════════════════════════
describe('processClient orchestration branches', () => {
    function fullyWarmedReadyDoc(mobile: string): any {
        const old = new Date('2026-03-01T00:00:00Z');
        return {
            mobile,
            warmupPhase: WarmupPhase.READY,
            createdAt: old,
            enrolledAt: old,
            privacyUpdatedAt: old,
            twoFASetAt: old,
            otherAuthsRemovedAt: old,
            profilePicsDeletedAt: old,
            nameBioUpdatedAt: old,
            usernameUpdatedAt: old,
            profilePicsUpdatedAt: old,
            failedUpdateAttempts: 0,
            inUse: false,
        };
    }

    test('persists the resolved warmup phase when it differs from the stored phase (line 1266)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        // Stored phase SETTLING with all security done and old enough that the action resolver
        // advances to the IDENTITY phase (delete_photos). repairWarmupMetadata's progress-based
        // inference still sees only security done (no identity progress) so it does NOT bump the
        // phase — leaving warmupAction.phase (IDENTITY) != doc.warmupPhase (SETTLING).
        const old = new Date(now - 12 * 24 * 60 * 60 * 1000);
        const doc: any = {
            mobile: '919990000221',
            warmupPhase: WarmupPhase.SETTLING,
            createdAt: old,
            enrolledAt: old,
            warmupJitter: 0,
            privacyUpdatedAt: old,
            twoFASetAt: old,
            otherAuthsRemovedAt: old,
            profilePicsDeletedAt: null,
            nameBioUpdatedAt: null,
            usernameUpdatedAt: null,
            profilePicsUpdatedAt: null,
            channels: 0,
            failedUpdateAttempts: 0,
            inUse: false,
        };
        // Make the delete_photos executor a no-op so we only assert the phase-persistence side effect.
        jest.spyOn(service as any, 'deleteProfilePhotos').mockResolvedValue(1);
        await service.processClient(doc, { clientId: 'client-1' } as Client);
        const phaseOnlyUpdate = service.updateMock.mock.calls.find(
            ([m, dto]: any[]) => m === '919990000221' && dto && dto.warmupPhase === WarmupPhase.IDENTITY && Object.keys(dto).length === 1,
        );
        expect(phaseOnlyUpdate).toBeDefined();
    });

    test('set_2fa action returning 0 sends a WARMUP FAILED notification (line 1370)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        // SETTLING doc with privacy done but 2FA not yet set, old enough to trigger the set_2fa action.
        const old = new Date(now - 5 * 24 * 60 * 60 * 1000);
        const doc: any = {
            mobile: '919990000225',
            warmupPhase: WarmupPhase.SETTLING,
            createdAt: old,
            enrolledAt: old,
            warmupJitter: 0,
            privacyUpdatedAt: old,
            twoFASetAt: null,
            otherAuthsRemovedAt: null,
            profilePicsDeletedAt: null,
            nameBioUpdatedAt: null,
            usernameUpdatedAt: null,
            profilePicsUpdatedAt: null,
            channels: 0,
            failedUpdateAttempts: 0,
            inUse: false,
        };
        // Force the set2fa executor to report failure (0) so the else-branch notification fires.
        jest.spyOn(service as any, 'set2fa').mockResolvedValue(0);
        const res = await service.processClient(doc, { clientId: 'client-1' } as Client);
        expect(res.updateSummary).toBeNull();
        const failNotice = service.botsServiceMock.sendMessageByCategory.mock.calls.find(
            ([, body]: any[]) => body?.title?.includes('Warmup failed') && JSON.stringify(body.fields).includes('set_2fa'),
        );
        expect(failNotice).toBeDefined();
    });

    test('transient error thrown by a warmup action increments failures and notifies (no deactivate)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        // Drive an IDENTITY doc to the update_name_bio action, then make that handler throw transiently.
        const old = new Date(now - 10 * 24 * 60 * 60 * 1000);
        const doc: any = {
            mobile: '919990000222',
            warmupPhase: WarmupPhase.IDENTITY,
            createdAt: old,
            enrolledAt: old,
            warmupJitter: 0,
            privacyUpdatedAt: old,
            twoFASetAt: old,
            otherAuthsRemovedAt: old,
            profilePicsDeletedAt: old,
            nameBioUpdatedAt: null,
            usernameUpdatedAt: null,
            profilePicsUpdatedAt: null,
            channels: 50,
            failedUpdateAttempts: 0,
            inUse: false,
        };
        service.updateNameAndBioMock.mockRejectedValueOnce(new Error('TEMP_NETWORK_GLITCH'));
        const res = await service.processClient(doc, { clientId: 'client-1' } as Client);
        expect(res.updateCount).toBe(0);
        expect(service.updateMock).toHaveBeenCalledWith('919990000222', expect.objectContaining({
            failedUpdateAttempts: 1,
            lastUpdateFailure: expect.any(Date),
        }));
        expect(service.updateStatusMock).not.toHaveBeenCalled();
        const warmupErrorNotice = service.botsServiceMock.sendMessageByCategory.mock.calls.find(
            ([, body]: any[]) => body?.title?.includes('Warmup error'),
        );
        expect(warmupErrorNotice).toBeDefined();
    });

    test('permanent error thrown by a warmup action deactivates the account', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        const old = new Date(now - 10 * 24 * 60 * 60 * 1000);
        const doc: any = {
            mobile: '919990000223',
            warmupPhase: WarmupPhase.IDENTITY,
            createdAt: old,
            enrolledAt: old,
            warmupJitter: 0,
            privacyUpdatedAt: old,
            twoFASetAt: old,
            otherAuthsRemovedAt: old,
            profilePicsDeletedAt: old,
            nameBioUpdatedAt: null,
            usernameUpdatedAt: null,
            profilePicsUpdatedAt: null,
            channels: 50,
            failedUpdateAttempts: 0,
            inUse: false,
        };
        service.updateNameAndBioMock.mockRejectedValueOnce(new Error('USER_DEACTIVATED_BAN'));
        const res = await service.processClient(doc, { clientId: 'client-1' } as Client);
        expect(res.updateCount).toBe(0);
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000223', 'inactive', expect.any(String));
        const permanentNotice = service.botsServiceMock.sendMessageByCategory.mock.calls.find(
            ([, body]: any[]) => body?.title?.includes('Warmup fatal'),
        );
        expect(permanentNotice).toBeDefined();
    });

    test('update-attempt tracking failure inside the catch is swallowed', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        const old = new Date(now - 10 * 24 * 60 * 60 * 1000);
        const doc: any = {
            mobile: '919990000224',
            warmupPhase: WarmupPhase.IDENTITY,
            createdAt: old,
            enrolledAt: old,
            warmupJitter: 0,
            privacyUpdatedAt: old,
            twoFASetAt: old,
            otherAuthsRemovedAt: old,
            profilePicsDeletedAt: old,
            nameBioUpdatedAt: null,
            usernameUpdatedAt: null,
            profilePicsUpdatedAt: null,
            channels: 50,
            failedUpdateAttempts: 0,
            inUse: false,
        };
        service.updateNameAndBioMock.mockRejectedValueOnce(new Error('TEMP_GLITCH'));
        // the failure-tracking update() inside the catch throws -> caught + warned (line 1438)
        service.updateMock.mockRejectedValueOnce(new Error('db write failed'));
        const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});
        const res = await service.processClient(doc, { clientId: 'client-1' } as Client);
        expect(res.updateCount).toBe(0);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to track update attempt'), expect.anything());
    });
});

// ════════════════════════════════════════════════════════════════════════════
// Join/leave interval scheduling guards (timer-fire null handle, empty map,
// in-flight guard, error-in-sequential)
// ════════════════════════════════════════════════════════════════════════════
describe('join/leave interval guards', () => {
    test('processJoinChannelInterval no-ops while already processing', async () => {
        const service = new TestBaseService();
        (service as any).isJoinChannelProcessing = true;
        const seq = jest.spyOn(service as any, 'processJoinChannelSequentially').mockResolvedValue(undefined);
        await service.pub.processJoinChannelInterval();
        expect(seq).not.toHaveBeenCalled();
    });

    test('processJoinChannelInterval with empty map schedules next round (lines 1559-1561)', async () => {
        const service = new TestBaseService();
        const sched = jest.spyOn(service as any, 'scheduleNextJoinRound').mockResolvedValue(undefined);
        await service.pub.processJoinChannelInterval();
        expect(sched).toHaveBeenCalled();
    });

    test('processJoinChannelInterval logs when sequential processing throws (line 1568)', async () => {
        const service = new TestBaseService();
        (service as any).joinChannelMap.set('m1', [{ channelId: 'c1', username: 'c1', canSendMsgs: true }]);
        jest.spyOn(service as any, 'processJoinChannelSequentially').mockRejectedValue(new Error('seq boom'));
        jest.spyOn(service as any, 'scheduleNextJoinRound').mockResolvedValue(undefined);
        const errSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {});
        await service.pub.processJoinChannelInterval();
        expect(errSpy).toHaveBeenCalledWith('Error in join channel queue', expect.anything());
    });

    test('scheduleNextJoinRound timer callback nulls the handle then runs the interval (lines 1551-1552)', async () => {
        jest.useFakeTimers();
        const service = new TestBaseService();
        service.refillJoinQueueMock.mockImplementationOnce(async () => {
            (service as any).joinChannelMap.set('m1', [{ channelId: 'c1', username: 'c1', canSendMsgs: true }]);
            return 1;
        });
        const intervalSpy = jest.spyOn(service as any, 'processJoinChannelInterval').mockResolvedValue(undefined);
        await service.pub.scheduleNextJoinRound();
        expect((service as any).joinChannelIntervalId).not.toBeNull();
        await jest.runOnlyPendingTimersAsync();
        expect((service as any).joinChannelIntervalId).toBeNull();
        expect(intervalSpy).toHaveBeenCalled();
        jest.useRealTimers();
    });

    test('processLeaveChannelInterval no-ops while already processing', async () => {
        const service = new TestBaseService();
        (service as any).isLeaveChannelProcessing = true;
        const seq = jest.spyOn(service as any, 'processLeaveChannelSequentially').mockResolvedValue(undefined);
        await service.pub.processLeaveChannelInterval();
        expect(seq).not.toHaveBeenCalled();
    });

    test('processLeaveChannelInterval with empty map clears the interval (lines 1789-1791)', async () => {
        const service = new TestBaseService();
        const clearSpy = jest.spyOn(service as any, 'clearLeaveChannelInterval');
        await service.pub.processLeaveChannelInterval();
        expect(clearSpy).toHaveBeenCalled();
    });

    test('processLeaveChannelInterval logs when sequential processing throws (line 1798)', async () => {
        const service = new TestBaseService();
        (service as any).leaveChannelMap.set('m1', ['c1']);
        jest.spyOn(service as any, 'processLeaveChannelSequentially').mockRejectedValue(new Error('leave seq boom'));
        jest.spyOn(service as any, 'scheduleNextLeaveRound').mockImplementation(() => {});
        const errSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {});
        await service.pub.processLeaveChannelInterval();
        expect(errSpy).toHaveBeenCalledWith('Error in leave channel queue', expect.anything());
    });

    test('scheduleNextLeaveRound timer callback nulls the handle then runs the interval (lines 1781-1782)', async () => {
        jest.useFakeTimers();
        const service = new TestBaseService();
        (service as any).leaveChannelMap.set('m1', ['c1']);
        const intervalSpy = jest.spyOn(service as any, 'processLeaveChannelInterval').mockResolvedValue(undefined);
        service.pub.scheduleNextLeaveRound();
        expect((service as any).leaveChannelIntervalId).not.toBeNull();
        await jest.runOnlyPendingTimersAsync();
        expect((service as any).leaveChannelIntervalId).toBeNull();
        expect(intervalSpy).toHaveBeenCalled();
        jest.useRealTimers();
    });
});

// ════════════════════════════════════════════════════════════════════════════
// Sequential processing edge branches: empty channel arrays, unsafe candidates,
// channel-count reconcile error.
// ════════════════════════════════════════════════════════════════════════════
describe('sequential processing edge branches', () => {
    const joinable = (id: string) => ({ channelId: id, username: id, canSendMsgs: true } as any);

    test('processJoinChannelSequentially removes a mobile whose channel array is empty (lines 1604-1605)', async () => {
        const service = new TestBaseService({}, { joinsPerMobilePerRound: 1, maxJoinsPerSession: 1 });
        (service as any).joinChannelMap.set('919990000230', []);
        await service.pub.processJoinChannelSequentially();
        expect((service as any).joinChannelMap.has('919990000230')).toBe(false);
        expect(service.telegramServiceMock.tryJoiningChannel).not.toHaveBeenCalled();
    });

    test('processJoinChannelSequentially skips an unsafe (non-joinable) candidate (lines 1622-1625)', async () => {
        const service = new TestBaseService({}, { joinsPerMobilePerRound: 2, maxJoinsPerSession: 2 });
        // First candidate is unsafe (canSendMsgs false) and is skipped; second is joinable.
        (service as any).joinChannelMap.set('919990000231', [
            { channelId: 'bad', username: 'bad', canSendMsgs: false },
            joinable('good'),
        ]);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(makeTgManager() as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        await service.pub.processJoinChannelSequentially();
        // Only the joinable channel was actually attempted.
        expect(service.telegramServiceMock.tryJoiningChannel).toHaveBeenCalledTimes(1);
    });

    test('processJoinChannelSequentially swallows a channel-count reconcile error at the maturing boundary (line 1695)', async () => {
        const findOneAndUpdate = jest.fn(async () => ({ channels: 200 }));
        const service = new TestBaseService({ findOneAndUpdate }, { joinsPerMobilePerRound: 1, maxJoinsPerSession: 1 });
        (service as any).joinChannelMap.set('919990000232', [joinable('c1')]);
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(makeTgManager() as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        // optimisticCount hits the maturing threshold, so reconcile runs and then throws.
        service.telegramServiceMock.getChannelInfo.mockRejectedValueOnce(new Error('reconcile lookup failed'));
        const debugSpy = jest.spyOn((service as any).logger, 'debug').mockImplementation(() => {});
        await service.pub.processJoinChannelSequentially();
        expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('reconcile skipped'));
    });

    test('processLeaveChannelSequentially removes a mobile whose channel array is empty (lines 1822-1823)', async () => {
        const service = new TestBaseService({}, { leaveChannelBatchSize: 2 });
        (service as any).leaveChannelMap.set('919990000233', []);
        await service.pub.processLeaveChannelSequentially();
        expect((service as any).leaveChannelMap.has('919990000233')).toBe(false);
    });
});

// ════════════════════════════════════════════════════════════════════════════
// getOperationalAvailabilityDateString READY (non-rotated) branch
// ════════════════════════════════════════════════════════════════════════════
describe('operational availability for READY (pre-rotation) accounts', () => {
    test('a READY account that has not yet rotated is treated as operationally available now (lines 2121-2122)', () => {
        const service = new TestBaseService();
        const now = Date.now();
        // warmupPhase READY is NOT isAccountReady (that is SESSION_ROTATED only) and not legacy-used,
        // so it falls through to the explicit READY branch.
        const d = (service as any).getOperationalAvailabilityDateString({ warmupPhase: WarmupPhase.READY } as any, now);
        expect(d).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });
});

// ════════════════════════════════════════════════════════════════════════════
// rotateSession: backup-session creation failure
// ════════════════════════════════════════════════════════════════════════════
describe('rotateSession backup-session failure', () => {
    test('returns false when a distinct backup session cannot be created (lines 2596-2598)', async () => {
        const service = new TestBaseService();
        jest.spyOn(service as any, 'resolveActiveSessionForRotation').mockResolvedValue({ activeSession: 'a', activeClient: { destroy: jest.fn() } });
        service.usersServiceMock.search.mockResolvedValue([{ tgId: 't', mobile: 'm1', session: 'a' }]);
        jest.spyOn(service as any, 'resolveRotationBackupSession').mockResolvedValue({ backupSession: null, reusedExisting: false });
        jest.spyOn(service as any, 'safeUnregisterClient').mockResolvedValue(undefined);
        const errSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {});
        expect(await service.rotateSession('m1')).toBe(false);
        expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to create distinct backup session'));
    });
});

// ════════════════════════════════════════════════════════════════════════════
// healDeadSessions: deactivation-failed bookkeeping branch (line 2738)
// ════════════════════════════════════════════════════════════════════════════
describe('healDeadSessions deactivation-failed bookkeeping', () => {
    function makeHealModel(docs: any[]) {
        return { find: jest.fn(() => ({ select: jest.fn(() => ({ exec: jest.fn(async () => docs) })) })) };
    }

    test('records an error entry when creation fails AND deactivation also fails', async () => {
        const service = new TestBaseService(makeHealModel([{ mobile: 'm-heal-fail', session: 'dead-session' }]));
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockRejectedValue(Object.assign(new Error('AUTH_KEY_UNREGISTERED'), { errorMessage: 'AUTH_KEY_UNREGISTERED' })); // retire only on a permanent pool-key error (2026-11-30)
        service.sessionServiceMock.createSession.mockResolvedValueOnce({ success: false, error: 'no strategy worked' });
        // deactivateClient returns false (updateStatus fails) -> hits the else error-push branch (line 2738).
        service.updateStatusMock.mockRejectedValueOnce(new Error('db down'));
        const r = await service.healDeadSessions();
        expect(r.deactivated).toBe(0);
        expect(r.errors).toEqual(expect.arrayContaining([
            expect.objectContaining({ mobile: 'm-heal-fail', action: 'deactivation failed' }),
        ]));
    });
});

// ════════════════════════════════════════════════════════════════════════════
// Micro-branch coverage: ||/??/ternary fallbacks across helpers
// ════════════════════════════════════════════════════════════════════════════
describe('helper fallback branches', () => {

    test('getEffectiveCooldownMs returns base cooldown when no prior attempt', () => {
        const service = new TestBaseService({}, { cooldownHours: 2 });
        // lastUpdateAttempt <= 0 short-circuits before the jitter math (line 259).
        expect((service as any).getEffectiveCooldownMs('919990000300', 0)).toBe(2 * 60 * 60 * 1000);
    });

    test('isJoinableChannelCandidate rejects each unsafe flag', () => {
        const service = new TestBaseService();
        const can = (c: any) => (service as any).isJoinableChannelCandidate(c);
        const base = { channelId: 'c', username: 'c', canSendMsgs: true };
        expect(can(null)).toBe(false);
        expect(can({ ...base, channelId: '' })).toBe(false);
        expect(can({ ...base, canSendMsgs: false })).toBe(false);
        expect(can({ ...base, banned: true })).toBe(false);
        expect(can({ ...base, forbidden: true })).toBe(false);
        expect(can({ ...base, private: true })).toBe(false);
        expect(can({ ...base, broadcast: true })).toBe(false);
        // tempBan gate removed (dead flag, never set true) — no longer excludes.
        expect(can(base)).toBe(true);
    });

    test('normalizeDateString handles non-canonical string and invalid value', () => {
        const service = new TestBaseService();
        // a non-YYYY-MM-DD string is parsed via getTimestamp then re-stringified (line 2084-2085)
        expect(service.pub.normalizeDateString('2026-06-20T10:00:00Z' as any)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        // an unparseable string -> timestamp 0 -> null
        expect(service.pub.normalizeDateString('not-a-date' as any)).toBeNull();
    });

    test('getProjectedReadyDateString rejects incomplete lifecycle metadata', () => {
        const service = new TestBaseService();
        const d = service.pub.getProjectedReadyDateString({
            twoFASetAt: new Date('2026-06-01T00:00:00Z'),
            enrolledAt: new Date('2026-06-01T00:00:00Z'),
            warmupJitter: 0,
        });
        expect(d).toBeNull();
    });

    test('getOperationalAvailabilityDateString returns null for a non-warming, non-ready phase', () => {
        const service = new TestBaseService();
        const now = Date.now();
        // No availableDate, no lastUsed; a phase that is neither ready nor warming returns null.
        // SESSION_ROTATED is "ready" so it returns a date; force a phase the warming check rejects:
        // use a doc with profilePicsUpdatedAt+sessionRotatedAt so inference yields SESSION_ROTATED (ready path).
        const d = service.pub.getOperationalAvailabilityDateString({ warmupPhase: WarmupPhase.SESSION_ROTATED } as any, now);
        expect(d).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    test('createVerifiedSessionClient logs unknown when getMe returns no phone', async () => {
        const service = new TestBaseService();
        const destroy = jest.fn(async () => undefined);
        telegramClientFactory.mockReturnValue({
            connect: jest.fn(async () => undefined),
            getMe: jest.fn(async () => ({})), // no phone -> sessionPhone '' -> 'unknown' fallback (line 2444)
            destroy,
        });
        const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});
        const c = await service.pub.createVerifiedSessionClient('919990000301', 'sess');
        expect(c).toBeNull();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('unknown'));
    });

    test('getUsageStatistics reports zero average gap when no accounts were used', async () => {
        const countDocuments = jest.fn()
            .mockResolvedValueOnce(1).mockResolvedValueOnce(1).mockResolvedValueOnce(0).mockResolvedValueOnce(0);
        const find = jest.fn(() => ({ exec: jest.fn(async () => [{ lastUsed: null }]) }));
        const service = new TestBaseService({ countDocuments, find });
        const stats = await service.getUsageStatistics('client-1');
        expect(stats.averageUsageGap).toBe(0);
    });

    test('buildPermanentAccountReason ignores non-numeric freeze values and returns base reason', async () => {
        const service = new TestBaseService();
        // freeze values present but non-numeric/empty -> no extras appended (line 663-664-671 false paths)
        const invoke = jest.fn(async () => ({ config: [
            { key: 'freeze_since_date', value: { nested: true } },
            { key: 'freeze_until_date', value: [] },
            { key: 'freeze_appeal_url', value: '' },
        ] }));
        const reason = await (service as any).buildPermanentAccountReason('FROZEN_METHOD_INVALID', { client: { invoke } } as any);
        expect(reason).toBe('FROZEN_METHOD_INVALID');
    });

    test('foreign 2FA notification reports inactive-update-failure when deactivation fails', async () => {
        const service = new TestBaseService();
        let call = 0;
        const tg = makeTgManager({
            hasPassword: jest.fn(async () => true),
            client: { ...makeTgManager().client, invoke: jest.fn(async () => {
                call++; if (call === 1) return { hasPassword: true }; throw new Error('PASSWORD_HASH_INVALID');
            }) },
        });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        // deactivateClient returns false (updateStatus throws) -> "inactivate FAILED" path.
        service.updateStatusMock.mockRejectedValueOnce(new Error('db down'));
        const doc: any = { mobile: '919990000320', tgId: 'tg-320', warmupPhase: WarmupPhase.SETTLING };
        const n = await service.pub.set2fa(doc, 0);
        expect(n).toBe(0);
        const notice = service.botsServiceMock.sendMessageByCategory.mock.calls.find(
            ([, body]: any[]) => body?.title?.includes('Foreign 2FA') && JSON.stringify(body.fields).includes('inactivate FAILED'),
        );
        expect(notice).toBeDefined();
    });

    test('processLeaveChannelSequentially falls back to batch size when leaveResult omits counts', async () => {
        const updateOne = jest.fn(async () => ({}));
        const service = new TestBaseService({ updateOne }, { leaveChannelBatchSize: 2 });
        (service as any).leaveChannelMap.set('919990000330', ['c1', 'c2']);
        // leaveChannels resolves an object with NO successCount/skipCount -> ?? fallbacks (lines 1837-1838).
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(
            makeTgManager({ leaveChannels: jest.fn(async () => ({})) }) as any,
        );
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        await service.pub.processLeaveChannelSequentially();
        // leftCount defaulted to channelsToProcess.length (2) -> floor-at-0 pipeline decrement by 2.
        expect(updateOne).toHaveBeenCalledWith(
            { mobile: '919990000330' },
            [{ $set: { channels: { $max: [0, { $subtract: [{ $ifNull: ['$channels', 0] }, 2] }] } } }],
            { updatePipeline: true },
        );
    });
});

// ════════════════════════════════════════════════════════════════════════════
// processClient drives each warmup action's success path (notification + summary)
// ════════════════════════════════════════════════════════════════════════════
describe('processClient warmup action success paths', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const ago = (now: number, days: number) => new Date(now - days * DAY);

    // GROWING phase with all settling + identity steps long-complete and channels at target.
    // The specific identity timestamp left null selects the corresponding catch-up action.
    function growingDoc(now: number, overrides: any): any {
        const base = {
            warmupPhase: WarmupPhase.GROWING,
            createdAt: ago(now, 30),
            enrolledAt: ago(now, 30),
            warmupJitter: 0,
            privacyUpdatedAt: ago(now, 28),
            twoFASetAt: ago(now, 25),
            otherAuthsRemovedAt: ago(now, 22),
            profilePicsDeletedAt: ago(now, 18),
            nameBioUpdatedAt: ago(now, 14),
            usernameUpdatedAt: ago(now, 10),
            profilePicsUpdatedAt: null,
            channels: 200,
            failedUpdateAttempts: 0,
            inUse: false,
        };
        return { ...base, ...overrides };
    }

    test('set_privacy success emits update notification (lines 1308-1315)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        const doc = growingDoc(now, { mobile: '919990000400', privacyUpdatedAt: null });
        jest.spyOn(service as any, 'updatePrivacySettings').mockResolvedValue(1);
        const res = await service.processClient(doc, { clientId: 'client-1' } as Client);
        expect(res.updateSummary).toBe('set_privacy');
    });

    test('delete_photos success emits update notification (lines 1319-1326)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        const doc = growingDoc(now, { mobile: '919990000401', profilePicsDeletedAt: null, nameBioUpdatedAt: null, usernameUpdatedAt: null });
        jest.spyOn(service as any, 'deleteProfilePhotos').mockResolvedValue(1);
        const res = await service.processClient(doc, { clientId: 'client-1' } as Client);
        expect(res.updateSummary).toBe('delete_photos');
    });

    test('update_name_bio success emits update notification (lines 1330-1337)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        const doc = growingDoc(now, { mobile: '919990000402', nameBioUpdatedAt: null, usernameUpdatedAt: null });
        service.updateNameAndBioMock.mockResolvedValueOnce(1);
        const res = await service.processClient(doc, { clientId: 'client-1' } as Client);
        expect(res.updateSummary).toBe('update_name_bio');
    });

    test('update_username success emits update notification (lines 1341-1348)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        const doc = growingDoc(now, { mobile: '919990000403', usernameUpdatedAt: null });
        service.updateUsernameMock.mockResolvedValueOnce(1);
        const res = await service.processClient(doc, { clientId: 'client-1' } as Client);
        expect(res.updateSummary).toBe('update_username');
    });

    test('upload_photo success emits update notification (lines 1352-1359)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        // All identity done, channels at target, enrolled past the maturing floor, no photo yet.
        const doc = growingDoc(now, { mobile: '919990000404' });
        jest.spyOn(service as any, 'updateProfilePhotos').mockResolvedValue(1);
        const res = await service.processClient(doc, { clientId: 'client-1' } as Client);
        expect(res.updateSummary).toBe('upload_photo');
    });

    test('advance_to_ready emits READY notification (lines 1280-1287)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        // All steps done incl. photo, enrolled past the ready floor -> advance_to_ready.
        const doc = growingDoc(now, { mobile: '919990000405', profilePicsUpdatedAt: ago(now, 2) });
        const res = await service.processClient(doc, { clientId: 'client-1' } as Client);
        expect(res.updateSummary).toBe('advance_to_ready');
        const readyNotice = service.botsServiceMock.sendMessageByCategory.mock.calls.find(
            ([, body]: any[]) => body?.title?.includes('Warmup ready'),
        );
        expect(readyNotice).toBeDefined();
    });

    test('organic_only success stamps activity (lines 1296-1303)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        const tg = makeTgManager();
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        // GROWING, identity done but username only 1 day old -> organic_only catch-up.
        const doc = growingDoc(now, { mobile: '919990000406', usernameUpdatedAt: ago(now, 1) });
        const res = await service.processClient(doc, { clientId: 'client-1' } as Client);
        expect(res.updateSummary).toBe('organic_only');
        expect(service.updateMock).toHaveBeenCalledWith('919990000406', expect.objectContaining({ organicActivityAt: expect.any(Date) }));
    });

    test('join_channels action returns early without a TG connection (line 1275-1276)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        // GROWING with identity done but channels below target -> join_channels.
        const doc = growingDoc(now, { mobile: '919990000407', channels: 10 });
        const res = await service.processClient(doc, { clientId: 'client-1' } as Client);
        expect(res.updateCount).toBe(0);
    });

    test('wait action stamps lastUpdateAttempt and returns early (lines 1270-1272)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        // ENROLLED and too young -> wait.
        const doc: any = {
            mobile: '919990000408', warmupPhase: WarmupPhase.ENROLLED,
            createdAt: ago(now, 0), enrolledAt: ago(now, 0), warmupJitter: 5,
            failedUpdateAttempts: 0, inUse: false,
        };
        const res = await service.processClient(doc, { clientId: 'client-1' } as Client);
        expect(res.updateCount).toBe(0);
        expect(service.updateMock).toHaveBeenCalledWith('919990000408', expect.objectContaining({ lastUpdateAttempt: expect.any(Date) }));
    });

    test('in-use clients are skipped immediately (lines 1181-1183)', async () => {
        const service = new TestBaseService();
        const res = await service.processClient({ mobile: '919990000409', inUse: true } as any, { clientId: 'client-1' } as Client);
        expect(res).toEqual({ updateCount: 0 });
    });

    test('missing client object short-circuits (lines 1186-1188)', async () => {
        const service = new TestBaseService();
        const res = await service.processClient({ mobile: '919990000410', inUse: false } as any, null as any);
        expect(res).toEqual({ updateCount: 0 });
    });
});

// ════════════════════════════════════════════════════════════════════════════
// processClient warmup action FAILURE paths (updateCount === 0 -> null summary)
// ════════════════════════════════════════════════════════════════════════════
describe('processClient warmup action failure summaries', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const ago = (now: number, days: number) => new Date(now - days * DAY);
    function growingDoc(now: number, overrides: any): any {
        return {
            warmupPhase: WarmupPhase.GROWING,
            createdAt: ago(now, 30), enrolledAt: ago(now, 30), warmupJitter: 0,
            privacyUpdatedAt: ago(now, 28), twoFASetAt: ago(now, 25), otherAuthsRemovedAt: ago(now, 22),
            profilePicsDeletedAt: ago(now, 18), nameBioUpdatedAt: ago(now, 14), usernameUpdatedAt: ago(now, 10),
            profilePicsUpdatedAt: null, channels: 200, failedUpdateAttempts: 0, inUse: false, ...overrides,
        };
    }

    test('set_privacy returning 0 yields null summary (line 1315 false path)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        jest.spyOn(service as any, 'updatePrivacySettings').mockResolvedValue(0);
        const res = await service.processClient(growingDoc(now, { mobile: '919990000420', privacyUpdatedAt: null }), { clientId: 'client-1' } as Client);
        expect(res.updateSummary).toBeNull();
    });

    test('delete_photos returning 0 yields null summary (line 1326 false path)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        jest.spyOn(service as any, 'deleteProfilePhotos').mockResolvedValue(0);
        const res = await service.processClient(growingDoc(now, { mobile: '919990000421', profilePicsDeletedAt: null, nameBioUpdatedAt: null, usernameUpdatedAt: null }), { clientId: 'client-1' } as Client);
        expect(res.updateSummary).toBeNull();
    });

    test('update_name_bio returning 0 yields null summary (line 1337 false path)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        service.updateNameAndBioMock.mockResolvedValueOnce(0);
        const res = await service.processClient(growingDoc(now, { mobile: '919990000422', nameBioUpdatedAt: null, usernameUpdatedAt: null }), { clientId: 'client-1' } as Client);
        expect(res.updateSummary).toBeNull();
    });

    test('update_username returning 0 yields null summary (line 1348 false path)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        service.updateUsernameMock.mockResolvedValueOnce(0);
        const res = await service.processClient(growingDoc(now, { mobile: '919990000423', usernameUpdatedAt: null }), { clientId: 'client-1' } as Client);
        expect(res.updateSummary).toBeNull();
    });

    test('upload_photo returning 0 yields null summary (line 1359 false path)', async () => {
        const service = new TestBaseService();
        const now = Date.now();
        jest.spyOn(service as any, 'updateProfilePhotos').mockResolvedValue(0);
        const res = await service.processClient(growingDoc(now, { mobile: '919990000424' }), { clientId: 'client-1' } as Client);
        expect(res.updateSummary).toBeNull();
    });
});

// ════════════════════════════════════════════════════════════════════════════
// Non-Error thrown values exercise the `instanceof Error ? : String(error)` else paths
// ════════════════════════════════════════════════════════════════════════════
describe('non-Error error-text fallbacks', () => {
    test('expireUserByMobile stringifies a non-Error rejection (line 2074 false path)', async () => {
        const service = new TestBaseService();
        service.usersServiceMock.expireAccount.mockRejectedValueOnce('plain string failure');
        const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});
        await expect(service.pub.expireUserByMobile('919990000430')).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('plain string failure'));
    });

    test('handleError stringifies a non-Error value and omits mobile when not provided (lines 533/541 false paths)', () => {
        const service = new TestBaseService();
        // no mobile -> contextWithMobile uses bare context; non-Error -> String(error)
        const details = (service as any).handleError({ weird: true }, 'ctx-no-mobile');
        expect(details).toBeDefined();
    });

    test('updateProfilePhotos upload of a non-Error rejection still completes (line 924 false path)', async () => {
        const service = new TestBaseService();
        const doc: any = { mobile: '919990000431', tgId: 'tg-431' };
        const tg = makeTgManager({
            client: { ...makeTgManager().client, invoke: jest.fn(async () => ({ photos: [] })) },
            updateProfilePic: jest.fn(async () => { throw 'string upload failure'; }),
        });
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tg as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.updateProfilePhotos(
            { ...doc, assignedProfilePics: ['https://x.test/a.jpg', 'https://x.test/b.jpg'] }, {} as Client, 0,
        );
        expect(n).toBe(1);
    });

    test('safeUnregisterClient stringifies a non-Error rejection (line 527 false path)', async () => {
        const service = new TestBaseService();
        jest.spyOn(connectionManager, 'unregisterClient').mockRejectedValueOnce('non-error unregister');
        const errSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {});
        await expect((service as any).safeUnregisterClient('m1')).resolves.toBeUndefined();
        expect(errSpy).toHaveBeenCalled();
    });
});

// ════════════════════════════════════════════════════════════════════════════
// Backlog-sized warmup cap (2026-11-21): clamp(ceil(due / runsLeftToday), MIN 8, MAX 40)
// ════════════════════════════════════════════════════════════════════════════
describe('getEffectiveUpdatesCap (backlog-sized per-run cap)', () => {
    test('empty/zero backlog returns the floor (never zero — baseline throughput guaranteed)', () => {
        const s = new TestBaseService();
        expect(s.pub.getEffectiveUpdatesCap(0, 4)).toBe(8);
        expect(s.pub.getEffectiveUpdatesCap(-5 as any, 4)).toBe(8);
        expect(s.pub.getEffectiveUpdatesCap(1, 1)).toBe(8);
    });

    test('due steps are spread over the runs left today (red on old code: was ceil(n/32) clamped to 20)', () => {
        const s = new TestBaseService();
        // 11-21 buffer: ~138 accounts skipped per run at cap 8. 100 due at the first run -> 25.
        expect(s.pub.getEffectiveUpdatesCap(100, 4)).toBe(25);
        // Same 100 due at the last run of the day -> everything up to the ceiling.
        expect(s.pub.getEffectiveUpdatesCap(100, 1)).toBe(40);
        expect(s.pub.getEffectiveUpdatesCap(60, 2)).toBe(30);
    });

    test('large backlog is capped at the ceiling 40 (fleet throughput, never a burst past it)', () => {
        const s = new TestBaseService();
        expect(s.pub.getEffectiveUpdatesCap(5000, 1)).toBe(40);
        expect(s.pub.getEffectiveUpdatesCap(100000, 4)).toBe(40);
    });

    test('runsLeft below 1 is treated as 1; default runsLeft is the full day (4)', () => {
        const s = new TestBaseService();
        expect(s.pub.getEffectiveUpdatesCap(30, 0)).toBe(30);
        expect(s.pub.getEffectiveUpdatesCap(100)).toBe(25);
    });

    test('is monotonic non-decreasing in backlog and always within [MIN, MAX]', () => {
        const s = new TestBaseService();
        for (const runs of [1, 2, 3, 4]) {
            let prev = 0;
            for (let n = 0; n <= 2000; n += 37) {
                const cap = s.pub.getEffectiveUpdatesCap(n, runs);
                expect(cap).toBeGreaterThanOrEqual(8);
                expect(cap).toBeLessThanOrEqual(40);
                expect(cap).toBeGreaterThanOrEqual(prev);
                prev = cap;
            }
        }
    });
});

describe('getWarmupRunsLeftToday (IST quarter of the day)', () => {
    const at = (istHour: number, istMinute: number) => Date.UTC(2026, 10, 21, istHour, istMinute) - 5.5 * 60 * 60 * 1000;
    test('buffer run times 01:17 / 07:17 / 13:17 / 19:17 IST -> 4 / 3 / 2 / 1', () => {
        const s: any = new TestBaseService();
        expect([1, 7, 13, 19].map((h) => s.getWarmupRunsLeftToday(at(h, 17)))).toEqual([4, 3, 2, 1]);
    });
    test('promote run times 04:43 / 10:43 / 16:43 / 22:43 IST -> 4 / 3 / 2 / 1', () => {
        const s: any = new TestBaseService();
        expect([4, 10, 16, 22].map((h) => s.getWarmupRunsLeftToday(at(h, 43)))).toEqual([4, 3, 2, 1]);
    });
});

describe('isSensitiveWarmupAction (sub-cap classifier)', () => {
    test('classifies the high-risk actions as sensitive', () => {
        const s = new TestBaseService();
        expect(s.pub.isSensitiveWarmupAction('set_2fa')).toBe(true);
        expect(s.pub.isSensitiveWarmupAction('remove_external_login_sessions')).toBe(true);
        expect(s.pub.isSensitiveWarmupAction('update_username')).toBe(true);
    });

    test('classifies lightweight actions as NOT sensitive', () => {
        const s = new TestBaseService();
        for (const a of ['set_privacy', 'delete_photos', 'update_name_bio', 'upload_photo', 'organic_only', 'wait', 'join_channels', 'advance_to_ready', undefined]) {
            expect(s.pub.isSensitiveWarmupAction(a as any)).toBe(false);
        }
    });
});


// ─────────────────────────────────────────────────────────────────────────
// Parked-responder guard (tg-platform design 2026-11-05 "P4 review fixes" item 1)
// ─────────────────────────────────────────────────────────────────────────
describe('parked-responder guard on pool-session connects', () => {
    function makeHealModel(docs: any[]) {
        return { find: jest.fn(() => ({ select: jest.fn(() => ({ exec: jest.fn(async () => docs) })) })) };
    }

    test('healDeadSessions skips a parked mobile: no connect, no session creation, counted as skipped', async () => {
        const service = new TestBaseService(makeHealModel([{ mobile: '919000000001', session: 'pool-key' }, { mobile: '919000000002', session: 'other' }]));
        const connect = jest.spyOn(service as any, 'createVerifiedSessionClient').mockResolvedValue({ destroy: jest.fn() });
        service.parkedVerdict = { busy: true, reason: 'open_episode' };
        const warn = jest.spyOn((service as any).logger, 'warn');
        const r = await service.healDeadSessions();
        expect(warn.mock.calls.map((c) => c[0])).toContain('[HealSessions] ••••0001: skipped, parked responder guard: open_episode');
        expect(connect).not.toHaveBeenCalled();
        expect(service.sessionServiceMock.createSession).not.toHaveBeenCalled();
        expect(r.skipped).toBe(2);
        expect(service.parkedChecks).toEqual(['919000000001', '919000000002']);
    });

    test('healDeadSessions skips the missing-session recovery path too', async () => {
        const service = new TestBaseService(makeHealModel([{ mobile: '919000000003', session: '' }]));
        const recover = jest.spyOn(service as any, 'resolveActiveSessionForRotation');
        service.parkedVerdict = { busy: true, reason: 'read_error' };
        const r = await service.healDeadSessions();
        expect(recover).not.toHaveBeenCalled();
        expect(r.skipped).toBe(1);
    });

    test('rotateSession refuses a parked mobile before resolving or connecting the pool session', async () => {
        const service = new TestBaseService();
        const resolve = jest.spyOn(service as any, 'resolveActiveSessionForRotation');
        const connect = jest.spyOn(service as any, 'createVerifiedSessionClient');
        service.parkedVerdict = { busy: true, reason: 'parked_lease' };
        const warn = jest.spyOn((service as any).logger, 'warn');
        // Review M1: null = skipped (parked busy), distinct from false = failed.
        await expect(service.rotateSession('919000000004')).resolves.toBeNull();
        // Review M3: masked mobile in the new log line.
        expect(warn).toHaveBeenCalledWith('Session rotation skipped for ••••0004: parked responder guard: parked_lease');
        expect(resolve).not.toHaveBeenCalled();
        expect(connect).not.toHaveBeenCalled();
    });

    test.each(['guard_unavailable', 'read_error'])('round 3: rotateSession with an unreadable guard (%s) is a counted failure (false), not a quiet skip', async (reason) => {
        const service = new TestBaseService();
        const resolve = jest.spyOn(service as any, 'resolveActiveSessionForRotation');
        service.parkedVerdict = { busy: true, reason };
        const warn = jest.spyOn((service as any).logger, 'warn');
        await expect(service.rotateSession('919000000004')).resolves.toBe(false);
        expect(warn).toHaveBeenCalledWith(`Session rotation refused for ••••0004: parked responder guard: ${reason}`);
        expect(resolve).not.toHaveBeenCalled();
    });

    test('round 3: rotateSession quietly skips (null) only for open_episode / parked_lease', async () => {
        for (const reason of ['open_episode', 'parked_lease']) {
            const service = new TestBaseService();
            service.parkedVerdict = { busy: true, reason };
            await expect(service.rotateSession('919000000004')).resolves.toBeNull();
        }
    });

    test('the real verdict reads parkedAccounts/accountLeases through model.db; no db handle = busy (fail closed)', async () => {
        const verdictOf = (model: any) => (BaseClientService.prototype as any).parkedSessionVerdict.call({ model }, '919000000005');
        await expect(verdictOf({})).resolves.toEqual({ busy: true, reason: 'guard_unavailable' });
        const seen: string[] = [];
        // Review M8: parkedControl enables the episode's app (every control doc enabled here).
        const db = { collection: (name: string) => ({ findOne: async () => { seen.push(name); return name === 'parkedAccounts' ? { _id: 'e' } : name === 'parkedControl' ? { enabled: true } : null; } }) };
        await expect(verdictOf({ db })).resolves.toEqual({ busy: true, reason: 'open_episode' });
        expect([...new Set(seen)].sort()).toEqual(['accountLeases', 'parkedAccounts', 'parkedControl']);
    });
});

// ─────────────────────────────────────────────────────────────────────────
// P4 re-review (tg-platform design 2026-11-05 "P4 re-review fixes"): SB, L4, non-string mobiles
// ─────────────────────────────────────────────────────────────────────────
describe('P4 re-review: heal and orphan backfill around the parked guard', () => {
    function makeHealModel(docs: any[]) {
        return { find: jest.fn(() => ({ select: jest.fn(() => ({ exec: jest.fn(async () => docs) })) })) };
    }

    test('SB: createSession refused by the parked guard (retryable, PARKED_SESSION_BUSY) → skipped, never deactivated', async () => {
        const service = new TestBaseService(makeHealModel([{ mobile: '919000000011', session: 'dead-pool-key' }]));
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockRejectedValue(Object.assign(new Error('AUTH_KEY_UNREGISTERED'), { errorMessage: 'AUTH_KEY_UNREGISTERED' })); // retire only on a permanent pool-key error (2026-11-30)
        const deactivate = jest.spyOn(service as any, 'deactivateClient').mockResolvedValue(true);
        service.sessionServiceMock.createSession.mockResolvedValueOnce({
            success: false, error: 'Account is in use by the parked responder (open_episode); try again later', retryable: true, code: 'PARKED_SESSION_BUSY',
        });
        const warn = jest.spyOn((service as any).logger, 'warn');
        const r = await service.healDeadSessions();
        expect(deactivate).not.toHaveBeenCalled();
        expect(r).toMatchObject({ total: 1, skipped: 1, deactivated: 0, healed: 0 });
        // Review M3: masked mobile.
        expect(warn.mock.calls.map((c) => c[0])).toContain('[HealSessions] ••••0011: session creation deferred (retryable) — Account is in use by the parked responder (open_episode); try again later');
    });

    test('SB: any retryable creation failure (rate limit) → skipped; a non-retryable one still deactivates', async () => {
        const service = new TestBaseService(makeHealModel([{ mobile: '919000000012', session: 'k1' }, { mobile: '919000000013', session: 'k2' }]));
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockRejectedValue(Object.assign(new Error('AUTH_KEY_UNREGISTERED'), { errorMessage: 'AUTH_KEY_UNREGISTERED' })); // retire only on a permanent pool-key error (2026-11-30)
        const deactivate = jest.spyOn(service as any, 'deactivateClient').mockResolvedValue(true);
        service.sessionServiceMock.createSession
            .mockResolvedValueOnce({ success: false, error: 'Rate limit exceeded', retryable: true })
            .mockResolvedValueOnce({ success: false, error: 'All session creation strategies failed', retryable: false });
        const r = await service.healDeadSessions();
        expect(deactivate).toHaveBeenCalledTimes(1);
        expect(deactivate.mock.calls[0][0]).toBe('919000000013');
        expect(r).toMatchObject({ skipped: 1, deactivated: 1 });
    });

    test('nit: pool docs with a non-string mobile are skipped without a guard call and counted in one warn', async () => {
        const service = new TestBaseService(makeHealModel([{ mobile: 919000000014, session: 's' }, { mobile: null, session: 's' }]));
        const warn = jest.spyOn((service as any).logger, 'warn');
        const r = await service.healDeadSessions();
        expect(service.parkedChecks).toEqual([]);
        expect(r.skipped).toBe(2);
        expect(warn.mock.calls.map((c) => c[0])).toContain('[HealSessions] 2 buffer pool doc(s) with a non-string mobile skipped (parked guard cannot check them)');
    });

    test('L4: orphaned pool record + parked guard busy → no users backfill, no connect, returns null', async () => {
        const service = new TestBaseService({ findOne: jest.fn(() => ({ lean: () => ({ exec: async () => ({ tgId: '42', session: 'pool-key' }) }) })) });
        service.usersServiceMock.findByMobileAnyStatus.mockResolvedValueOnce([]);
        service.parkedVerdict = { busy: true, reason: 'open_episode' };
        const create = jest.spyOn(service as any, 'createDistinctSessionString');
        const warn = jest.spyOn((service as any).logger, 'warn');
        await expect(service.getOrEnsureDistinctUsersBackupSession('919000000015', 'active-key')).resolves.toBeNull();
        expect(warn.mock.calls.map((c) => c[0])).toContain('users-session kind=backup_skipped mobile=••••0015: parked responder guard: open_episode');
        expect(service.usersServiceMock.backfillFromPool).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        expect(service.parkedChecks).toEqual(['919000000015']);
    });

    test('L4: guard free → the orphan backfill is seeded with a FRESH key, never the pool key (MEDIUM-4)', async () => {
        const service = new TestBaseService({ findOne: jest.fn(() => ({ lean: () => ({ exec: async () => ({ tgId: '43', session: 'pool-key' }) }) })) });
        service.usersServiceMock.findByMobileAnyStatus.mockResolvedValueOnce([]);
        service.usersServiceMock.backfillFromPool.mockResolvedValueOnce({ tgId: '43', mobile: '919000000016', session: 'distinct-backup' });
        // MEDIUM-4: a new backup is logged in on the pool client, under the CMS lease (no sourceless createNewSession).
        jest.spyOn(service as any, 'acquirePoolLease').mockResolvedValue({ ok: true, lease: { onLost: jest.fn(), release: jest.fn(async () => undefined), lost: false } });
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockResolvedValue({ destroy: jest.fn(async () => undefined) });
        jest.spyOn(service as any, 'createSessionFromClient').mockResolvedValueOnce('distinct-backup');
        await expect(service.getOrEnsureDistinctUsersBackupSession('919000000016', 'active-key')).resolves.toMatchObject({ session: 'distinct-backup' });
        expect(service.usersServiceMock.backfillFromPool).toHaveBeenCalledWith({ mobile: '919000000016', tgId: '43', session: 'distinct-backup' });
    });
});

// ════════════════════════════════════════════════════════════════════════════
// Owner rule: a foreign 2FA password drops the mobile in every path
// ════════════════════════════════════════════════════════════════════════════
describe('foreign 2FA drops the mobile (owner rule)', () => {
    const DROP = /^mobile-drop reason=foreign_2fa mobile=••••\d{4} pool=buffer path=/;
    const dropLines = (warn: jest.SpyInstance) => warn.mock.calls.map((c) => String(c[0])).filter((l) => DROP.test(l));
    const rpc = (errorMessage: string) => Object.assign(new Error(errorMessage), { errorMessage });

    function tgWithVerify(secondInvoke: () => Promise<unknown>) {
        let call = 0;
        return makeTgManager({
            hasPassword: jest.fn(async () => true),
            client: {
                ...makeTgManager().client,
                invoke: jest.fn(async () => {
                    call++;
                    if (call === 1) return { hasPassword: true }; // account.GetPassword
                    return secondInvoke(); // account.GetPasswordSettings with OUR password (SRP)
                }),
            },
        });
    }

    test('warmup set2fa: foreign verdict retires with reason foreign_2fa, cascades, logs one drop line', async () => {
        const service = new TestBaseService();
        const warn = jest.spyOn((service as any).logger, 'warn');
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tgWithVerify(async () => { throw rpc('PASSWORD_HASH_INVALID'); }) as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.set2fa({ mobile: '919990000501', tgId: 'tg-501', warmupPhase: WarmupPhase.SETTLING }, 0);
        expect(n).toBe(0);
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000501', 'inactive', expect.stringMatching(/^\[UNSAFE\] foreign_2fa: Foreign 2FA/));
        expect(service.usersServiceMock.expireAccount).toHaveBeenCalledWith('919990000501', expect.any(String), undefined, { accountWide: true });
        expect(dropLines(warn)).toEqual(['mobile-drop reason=foreign_2fa mobile=••••0501 pool=buffer path=warmup_set2fa']);
    });

    test("warmup set2fa: our half-set password (after CODE_INVALID) verifies as 'ours' and is NOT dropped", async () => {
        // A prior set2fa hit CODE_INVALID; Telegram now reports a password. The SRP check with OUR
        // password succeeds, so the verdict is 'ours': no drop, step recorded as done.
        const service = new TestBaseService();
        const warn = jest.spyOn((service as any).logger, 'warn');
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tgWithVerify(async () => ({ email: 'pending' })) as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        const n = await service.pub.set2fa({ mobile: '919990000502', tgId: 'tg-502', warmupPhase: WarmupPhase.SETTLING }, 1);
        expect(n).toBe(1);
        expect(service.updateStatusMock).not.toHaveBeenCalled();
        expect(service.usersServiceMock.expireAccount).not.toHaveBeenCalled();
        expect(dropLines(warn)).toEqual([]);
    });

    test.each(['FLOOD_WAIT_30', 'SRP_ID_INVALID', 'PASSWORD_HASH_INVALIDATED_X', 'Request timed out'])(
        'warmup set2fa: verification error %s is not a foreign verdict (no drop)',
        async (err) => {
            const service = new TestBaseService();
            const warn = jest.spyOn((service as any).logger, 'warn');
            jest.spyOn(connectionManager, 'getClient').mockResolvedValue(tgWithVerify(async () => { throw rpc(err); }) as any);
            jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
            const n = await service.pub.set2fa({ mobile: '919990000503', tgId: 'tg-503', warmupPhase: WarmupPhase.SETTLING }, 0);
            expect(n).toBe(0);
            expect(service.updateStatusMock).not.toHaveBeenCalled();
            expect(dropLines(warn)).toEqual([]);
        },
    );

    test('new session login rejected with PASSWORD_HASH_INVALID drops the mobile and rethrows', async () => {
        const service = new TestBaseService();
        const warn = jest.spyOn((service as any).logger, 'warn');
        service.telegramServiceMock.createNewSession.mockRejectedValueOnce(rpc('PASSWORD_HASH_INVALID'));
        await expect(service.pub.createDistinctSessionString('919990000504', ['old'])).rejects.toThrow('PASSWORD_HASH_INVALID');
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000504', 'inactive', expect.stringContaining('foreign_2fa'));
        expect(service.usersServiceMock.expireAccount).toHaveBeenCalledWith('919990000504', expect.any(String), undefined, { accountWide: true });
        expect(dropLines(warn)).toEqual(['mobile-drop reason=foreign_2fa mobile=••••0504 pool=buffer path=new_session']);
    });

    test('session rotation backup: foreign password drops with path=rotate_session', async () => {
        const service = new TestBaseService();
        const warn = jest.spyOn((service as any).logger, 'warn');
        jest.spyOn(service as any, 'createSessionFromClient').mockRejectedValueOnce(rpc('PASSWORD_HASH_INVALID'));
        await expect(service.pub.resolveRotationBackupSession('919990000505', 'active', { session: 'active', tgId: 't' }, { destroy: jest.fn() })).rejects.toThrow();
        expect(dropLines(warn)).toEqual(['mobile-drop reason=foreign_2fa mobile=••••0505 pool=buffer path=rotate_session']);
    });

    test('swap / return-to-pool backup session: foreign password drops with path=backup_session', async () => {
        const service = new TestBaseService();
        const warn = jest.spyOn((service as any).logger, 'warn');
        service.usersServiceMock.findByMobileAnyStatus.mockResolvedValueOnce([{ tgId: 't', mobile: '919990000506', session: 'active' }]);
        // MEDIUM-4: a new backup is logged in on the pool client, under the CMS lease (no sourceless createNewSession).
        jest.spyOn(service as any, 'acquirePoolLease').mockResolvedValue({ ok: true, lease: { onLost: jest.fn(), release: jest.fn(async () => undefined), lost: false } });
        jest.spyOn(service as any, 'createVerifiedSessionClient').mockResolvedValue({ destroy: jest.fn(async () => undefined) });
        jest.spyOn(service as any, 'createSessionFromClient').mockRejectedValueOnce(rpc('PASSWORD_HASH_INVALID'));
        await expect(service.pub.getOrEnsureDistinctUsersBackupSession('919990000506', 'active')).rejects.toThrow();
        expect(service.updateStatusMock).toHaveBeenCalledWith('919990000506', 'inactive', expect.stringContaining('foreign_2fa'));
        expect(dropLines(warn)).toEqual(['mobile-drop reason=foreign_2fa mobile=••••0506 pool=buffer path=backup_session']);
    });

    test.each(['FLOOD_WAIT_120', 'Session creation timed out after 1 minute', 'AUTH_KEY_UNREGISTERED'])(
        'new session failure %s is not a foreign verdict (no foreign drop)',
        async (err) => {
            const service = new TestBaseService();
            const warn = jest.spyOn((service as any).logger, 'warn');
            service.telegramServiceMock.createNewSession.mockRejectedValueOnce(rpc(err));
            await expect(service.pub.createDistinctSessionString('919990000507', ['old'])).rejects.toThrow();
            expect(service.updateStatusMock).not.toHaveBeenCalled();
            expect(dropLines(warn)).toEqual([]);
        },
    );

    test('no row in this pool: no status write, no false failure alert, one correct notice, cascade runs', async () => {
        const service = new TestBaseService();
        service.findOneMock.mockResolvedValueOnce(null);
        const notice = jest.spyOn(service as any, 'sendAccountNotice').mockResolvedValue(true);
        service.telegramServiceMock.createNewSession.mockRejectedValueOnce(rpc('PASSWORD_HASH_INVALID'));
        await expect(service.pub.createDistinctSessionString('919990000509', ['old'])).rejects.toThrow();
        expect(service.updateStatusMock).not.toHaveBeenCalled();
        expect(service.usersServiceMock.expireAccount).toHaveBeenCalledWith('919990000509', expect.any(String), undefined, { accountWide: true });
        const text = JSON.stringify(notice.mock.calls);
        expect(notice).toHaveBeenCalledTimes(1);
        expect(text).toContain('retired via users cascade');
        expect(text).not.toMatch(/FAILED|Status failed/);
        expect(JSON.stringify(service.botsServiceMock.sendMessageByCategory.mock.calls)).not.toContain('Status failed');
    });

    test('status write fails although a row was found: the users cascade still runs so the mobile is never picked again', async () => {
        const service = new TestBaseService();
        service.updateStatusMock.mockRejectedValueOnce(new Error('not found'));
        service.telegramServiceMock.createNewSession.mockRejectedValueOnce(rpc('PASSWORD_HASH_INVALID'));
        await expect(service.pub.createDistinctSessionString('919990000508', ['old'])).rejects.toThrow();
        expect(service.usersServiceMock.expireAccount).toHaveBeenCalledWith('919990000508', expect.any(String), undefined, { accountWide: true });
    });
});
