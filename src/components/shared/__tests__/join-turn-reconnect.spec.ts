/**
 * Join turn + weekly reconnect (owner 2026-12-02):
 *   - select (sweep and refill) reads the DB only: 0 connects, accounts queued closest-first;
 *   - each account's round turn connects, reads its channels, writes the count and lastConnectedAt,
 *     builds its own join list and joins;
 *   - the reconnect check connects every active entry at least once a week, oldest first, never a
 *     main or an inUse account, and never during a round turn (one lane).
 *
 * Real MongoDB (memory server) + real BufferClientService; only Telegram externals are mocked.
 */
import { Connection, Model } from 'mongoose';
import { BufferClient, BufferClientSchema } from '../../buffer-clients/schemas/buffer-client.schema';
import { BufferClientService } from '../../buffer-clients/buffer-client.service';
import {
    WarmupPhase, reconnectQuota, RECONNECT_DUE_MS, RECONNECT_MAX_PER_RUN,
    BUFFER_RECONNECT_RUN, BUFFER_RECONNECT_MAX_PER_RUN, BUFFER_RECONNECT_TIME_LIMIT_MS, BUFFER_RECONNECT_WINDOW_HOURS,
} from '../base-client.service';
import { maskMobile } from '../../monitor/monitor-util';
import {
    MongoTestContext, startMongo, stopMongo,
    makeBufferClientData, resetCounter,
    mockBotsService, mockActiveChannelsService, mockChannelsService, mockSessionService,
} from '../../__tests__/api-test-helpers';
import { connectionManager } from '../../Telegram/utils/connection-manager';
import * as channelInfoModule from '../../../utils/telegram-utils/channelinfo';

jest.mock('telegram/Helpers', () => ({
    ...jest.requireActual('telegram/Helpers'),
    sleep: jest.fn(() => Promise.resolve()),
}));
jest.mock('../../../utils/fetchWithTimeout', () => ({
    fetchWithTimeout: jest.fn(() => Promise.resolve({ ok: true })),
}));
jest.mock('../../../utils/bot-notice', () => ({
    sendBotNotice: jest.fn(() => Promise.resolve({ sent: true })),
}));
jest.mock('../../../utils/isPermanentError', () => ({
    __esModule: true,
    default: jest.fn(() => false),
}));

const DAY = 24 * 60 * 60 * 1000;
const MAIN = '15559999999';

describe('join turn + weekly reconnect (2026-12-02)', () => {
    let ctx: MongoTestContext;
    let connection: Connection;
    let BufferClientModel: Model<BufferClient>;
    let service: BufferClientService;
    let activeChannelsService: ReturnType<typeof mockActiveChannelsService>;
    let telegramService: any;
    let logs: string[];

    beforeAll(async () => {
        jest.setTimeout(60_000);
        ctx = await startMongo('join-turn-reconnect-test');
        connection = ctx.connection;
        BufferClientModel = connection.model<BufferClient>('BufferClientTurn', BufferClientSchema);
        await BufferClientModel.init();
    });

    afterAll(async () => {
        await stopMongo(ctx);
    });

    beforeEach(() => {
        resetCounter();
        activeChannelsService = mockActiveChannelsService();
        const channelsService: any = mockChannelsService();
        channelsService.getActiveChannels = jest.fn().mockResolvedValue([]);
        telegramService = {
            hasActiveClientSetup: jest.fn(() => false),
            getActiveClientSetupMobiles: jest.fn(() => []),
            tryJoiningChannel: jest.fn(async () => undefined),
        };
        service = new BufferClientService(
            BufferClientModel as any,
            telegramService,
            { search: jest.fn(async () => []), update: jest.fn(async () => 1), findByMobileAnyStatus: jest.fn(async () => []) } as any,
            activeChannelsService as any,
            {
                findAll: jest.fn(async () => [{ clientId: 'test-client-1', mobile: MAIN }]),
                getActiveClientAssignment: jest.fn(async () => null),
            } as any,
            channelsService as any,
            { findAll: jest.fn(async () => []), existsByMobile: jest.fn(async () => false), model: connection.model<any>('PromoteForTurn', BufferClientSchema) } as any,
            mockSessionService() as any,
            mockBotsService() as any,
        );
        jest.spyOn(service as any, 'createTimeout').mockImplementation(() => 1 as any);
        logs = [];
        const logger = (service as any).logger;
        for (const level of ['log', 'warn']) {
            jest.spyOn(logger, level).mockImplementation((...args: unknown[]) => { logs.push(String(args[0])); });
        }
    });

    afterEach(async () => {
        await BufferClientModel.deleteMany({});
        jest.restoreAllMocks();
    });

    const line = (prefix: string) => logs.filter((l) => l.startsWith(prefix));

    async function seed(mobile: string, fields: Record<string, unknown>) {
        await service.create(makeBufferClientData({ mobile, status: 'active', clientId: 'test-client-1' }));
        await BufferClientModel.collection.updateOne({ mobile }, { $set: { warmupJitter: 0, ...fields } });
    }

    function stubTelegram(idsFor: (mobile: string) => string[] = () => []) {
        const getClient = jest.spyOn(connectionManager, 'getClient').mockImplementation((async (mobile: string) => ({ client: { mobile } })) as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
        jest.spyOn(channelInfoModule, 'channelInfo').mockImplementation((async (client: any) => ({
            ids: idsFor(client.mobile), canSendFalseCount: 0, canSendFalseChats: [],
        })) as any);
        activeChannelsService.getActiveChannels.mockResolvedValue([{ channelId: 'n1', username: 'n1', canSendMsgs: true }]);
        return getClient;
    }

    const ids = (n: number) => Array.from({ length: n }, (_, i) => `id${i}`);

    describe('select', () => {
        it('the sweep makes 0 connects and queues accounts closest to the floor first, each to build its list at its turn', async () => {
            await seed('15580000001', { warmupPhase: WarmupPhase.GROWING, channels: 10 });
            await seed('15580000002', { warmupPhase: WarmupPhase.GROWING, channels: 190 });
            await seed('15580000003', { warmupPhase: WarmupPhase.GROWING, channels: 150 });
            const getClient = stubTelegram();

            await service.joinchannelForBufferClients(false);

            expect(getClient).not.toHaveBeenCalled();
            const map: Map<string, unknown[]> = (service as any).joinChannelMap;
            expect([...map.keys()]).toEqual(['15580000002', '15580000003', '15580000001']);
            expect([...map.values()].every((list) => list.length === 0)).toBe(true);
            expect(line('join-sweep kind=select')[0]).toContain('connects=0 picked=3');
        });

        it('the refill makes 0 connects', async () => {
            await seed('15580100001', { warmupPhase: WarmupPhase.GROWING, channels: 50 });
            await seed('15580100002', { warmupPhase: WarmupPhase.GROWING, channels: 120 });
            const getClient = stubTelegram();

            const added = await service.refillJoinQueue();

            expect(added).toBe(2);
            expect(getClient).not.toHaveBeenCalled();
            expect(line('join-sweep kind=select source=refill')[0]).toContain('connects=0 picked=2');
        });
    });

    describe('round turn', () => {
        it('connects, writes the live count and lastConnectedAt, builds its own list and joins', async () => {
            await seed('15580200001', { warmupPhase: WarmupPhase.GROWING, channels: 150 });
            const getClient = stubTelegram(() => ids(152));
            await service.refillJoinQueue();
            expect(getClient).not.toHaveBeenCalled();
            const before = Date.now();

            await (service as any).processJoinChannelSequentially();

            expect(getClient).toHaveBeenCalledWith('15580200001', expect.anything());
            expect(telegramService.tryJoiningChannel).toHaveBeenCalledTimes(1);
            expect(telegramService.tryJoiningChannel).toHaveBeenCalledWith('15580200001', expect.objectContaining({ channelId: 'n1' }));
            const doc: any = await BufferClientModel.collection.findOne({ mobile: '15580200001' });
            expect(doc.channels).toBe(153);
            expect(new Date(doc.lastConnectedAt).getTime()).toBeGreaterThanOrEqual(before);
        });

        it('a live count at the floor joins nothing and leaves the queue', async () => {
            await seed('15580300001', { warmupPhase: WarmupPhase.GROWING, channels: 195 });
            stubTelegram(() => ids(200));
            await service.refillJoinQueue();

            await (service as any).processJoinChannelSequentially();

            expect(telegramService.tryJoiningChannel).not.toHaveBeenCalled();
            expect((service as any).joinChannelMap.has('15580300001')).toBe(false);
        });

        it('every users row expired: the turn skips it with no connect, one backup_expired warning a day', async () => {
            await seed('15580230001', { warmupPhase: WarmupPhase.GROWING, channels: 100 });
            await seed('15580230002', { warmupPhase: WarmupPhase.GROWING, channels: 120 });
            const getClient = stubTelegram(() => ids(120));
            const users = (service as any).usersService;
            users.findByMobileAnyStatus.mockImplementation(async (mobile: string) => mobile === '15580230001'
                ? [{ mobile, expired: true }, { mobile, expired: true }]
                : [{ mobile, expired: true }, { mobile, expired: false }]);

            await service.refillJoinQueue();
            await (service as any).processJoinChannelSequentially();
            await service.refillJoinQueue();
            await (service as any).processJoinChannelSequentially();

            // ...01 (all rows expired) is never connected; ...02 has one live row and connects as before.
            expect(getClient.mock.calls.map(([m]) => m)).not.toContain('15580230001');
            expect(getClient.mock.calls.map(([m]) => m)).toContain('15580230002');
            expect((service as any).joinChannelMap.has('15580230001')).toBe(false);
            expect(line('users-session kind=backup_expired')).toEqual([
                `users-session kind=backup_expired pool=buffer mobile=${maskMobile('15580230001')} rows=2 action=skip_join_turn`,
            ]);
        });

        it('no users rows at all is not the expired case: the turn still tries to connect', async () => {
            await seed('15580240001', { warmupPhase: WarmupPhase.GROWING, channels: 100 });
            const getClient = stubTelegram(() => ids(100));
            await service.refillJoinQueue();
            await (service as any).processJoinChannelSequentially();
            expect(getClient).toHaveBeenCalledWith('15580240001', expect.anything());
            expect(line('users-session kind=backup_expired')).toHaveLength(0);
        });

        it('buffer never tries an approval-only channel: flagged on the list or flagged since', async () => {
            await seed('15580250001', { warmupPhase: WarmupPhase.GROWING, channels: 100 });
            stubTelegram(() => ids(100));
            activeChannelsService.getActiveChannels.mockResolvedValue([
                { channelId: 'a1', username: 'a1', canSendMsgs: true, joinRequestRequired: true },
                { channelId: 'a2', username: 'a2', canSendMsgs: true },
                { channelId: 'a3', username: 'a3', canSendMsgs: true },
            ]);
            // a2 was flagged by another account's request after this list was built.
            (activeChannelsService as any).findOne = jest.fn(async (id: string) => (id === 'a2'
                ? { channelId: 'a2', username: 'a2', canSendMsgs: true, joinRequestRequired: true }
                : null));
            await service.refillJoinQueue();

            await (service as any).processJoinChannelSequentially();

            // The selection asks for approval-only channels to be left out.
            expect(activeChannelsService.getActiveChannels).toHaveBeenCalledWith(expect.any(Number), 0, expect.any(Array), { excludeJoinRequestRequired: true });
            expect(telegramService.tryJoiningChannel.mock.calls.map(([, ch]: any[]) => ch.channelId)).toEqual(['a3']);
        });

        it('an account retired or gone live after select is never connected at its turn', async () => {
            await seed('15580210001', { warmupPhase: WarmupPhase.GROWING, channels: 100 });
            await seed('15580210002', { warmupPhase: WarmupPhase.GROWING, channels: 120 });
            const getClient = stubTelegram(() => ids(120));
            await service.refillJoinQueue();
            await BufferClientModel.collection.updateOne({ mobile: '15580210001' }, { $set: { status: 'inactive' } });
            await BufferClientModel.collection.updateOne({ mobile: '15580210002' }, { $set: { inUse: true } });

            await (service as any).processJoinChannelSequentially();

            expect(getClient).not.toHaveBeenCalled();
            expect(telegramService.tryJoiningChannel).not.toHaveBeenCalled();
            expect((service as any).joinChannelMap.size).toBe(0);
        });

        it('uses the phase at the turn: an account warmup moved to ready at the floor gets no ordinary joins', async () => {
            await seed('15580220001', { warmupPhase: WarmupPhase.MATURING, channels: 150 });
            stubTelegram(() => ids(210));
            await service.refillJoinQueue();
            await BufferClientModel.collection.updateOne({ mobile: '15580220001' }, { $set: { warmupPhase: WarmupPhase.READY } });

            await (service as any).processJoinChannelSequentially();

            expect(telegramService.tryJoiningChannel).not.toHaveBeenCalled();
            expect((service as any).joinChannelMap.has('15580220001')).toBe(false);
        });

        it('10 or more channels it cannot post in: queues leaves at the turn, no joins', async () => {
            await seed('15580400001', { warmupPhase: WarmupPhase.GROWING, channels: 100 });
            stubTelegram(() => ids(100));
            (channelInfoModule.channelInfo as jest.Mock).mockImplementation((async () => ({
                ids: ids(100), canSendFalseCount: 12, canSendFalseChats: Array.from({ length: 12 }, (_, i) => `bad${i}`),
            })) as any);
            await service.refillJoinQueue();

            await (service as any).processJoinChannelSequentially();

            expect(telegramService.tryJoiningChannel).not.toHaveBeenCalled();
            expect((service as any).leaveChannelMap.get('15580400001')).toHaveLength(12);
        });
    });

    describe('weekly reconnect check', () => {
        const ago = (days: number) => new Date(Date.now() - days * DAY);

        it('connects due entries oldest first; never a main, an inUse or an inactive account, or one connected within 6 days', async () => {
            await seed('15580500001', { warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(8) });
            await seed('15580500002', { warmupPhase: WarmupPhase.SESSION_ROTATED, lastChecked: ago(20), organicActivityAt: ago(20) });
            await seed('15580500003', { warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(2) });
            await seed('15580500004', { warmupPhase: WarmupPhase.SESSION_ROTATED, inUse: true, lastChecked: ago(30) });
            // The live client mobile (create() refuses it, so insert it directly).
            await BufferClientModel.collection.insertOne({ ...makeBufferClientData({ mobile: MAIN, status: 'active', clientId: 'test-client-1' }), warmupPhase: WarmupPhase.SESSION_ROTATED, lastChecked: ago(30) } as any);
            await seed('15580500006', { warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(30) });
            await BufferClientModel.collection.updateOne({ mobile: '15580500006' }, { $set: { status: 'inactive' } });
            await seed('15580500007', { warmupPhase: WarmupPhase.SETTLING, lastConnectedAt: ago(30), organicActivityAt: ago(1) });
            await seed('15580500008', { warmupPhase: WarmupPhase.IDENTITY });
            const checked: string[] = [];
            jest.spyOn(service as any, 'runHealthCheck').mockImplementation((async (mobile: string) => {
                checked.push(mobile);
                return { passed: true, performed: true, reason: 'pool_session_ok' };
            }) as any);
            // Small fixture: pin the quota so the run shows the whole order.
            jest.spyOn(service as any, 'reconnectQuotaFor').mockReturnValue(10);

            const result = await service.runReconnectChecks();

            // Never connected (no stamp) first, then 20 days, then 8 days.
            expect(checked).toEqual(['15580500008', '15580500002', '15580500001']);
            expect(result).toEqual(expect.objectContaining({ due: 3, connected: 3 }));
            expect(line('reconnect-check kind=run')[0]).toContain('pool=buffer');
        });

        it('rechecks each candidate after taking the lane: one connected or retired meanwhile is skipped', async () => {
            await seed('15580650001', { warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(9) });
            await seed('15580650002', { warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(8) });
            await seed('15580650003', { warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(7) });
            const realSelect = (service as any).selectReconnectCandidates.bind(service);
            jest.spyOn(service as any, 'selectReconnectCandidates').mockImplementation((async (...args: unknown[]) => {
                const out = await realSelect(...args);
                // While the run waits: a join turn connects ...01, and ...02 is retired.
                await BufferClientModel.collection.updateOne({ mobile: '15580650001' }, { $set: { lastConnectedAt: new Date() } });
                await BufferClientModel.collection.updateOne({ mobile: '15580650002' }, { $set: { status: 'inactive' } });
                return out;
            }) as any);
            jest.spyOn(service as any, 'reconnectQuotaFor').mockReturnValue(10);
            const spy = jest.spyOn(service as any, 'runHealthCheck').mockResolvedValue({ passed: true, performed: true, reason: 'ok' });

            const out = await service.runReconnectChecks();

            expect(spy.mock.calls.map(([m]) => m)).toEqual(['15580650003']);
            expect(out).toEqual(expect.objectContaining({ due: 3, connected: 1, skipped: 2 }));
        });

        it('stops at the hourly quota and leaves the rest for the next run', async () => {
            for (let i = 0; i < 30; i++) await seed(`155806${String(i).padStart(5, '0')}`, { warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(7 + i) });
            const checked: string[] = [];
            jest.spyOn(service as any, 'runHealthCheck').mockImplementation((async (mobile: string) => {
                checked.push(mobile);
                return { passed: true, performed: true, reason: 'ok' };
            }) as any);

            await service.runReconnectChecks();

            // 30 active entries, all due: max(ceil(30/144), ceil(30/12)) = 3.
            expect(checked).toEqual(['15580600029', '15580600028', '15580600027']);
        });

        it('waits for a round turn in progress: it never connects during a turn', async () => {
            await seed('15580700001', { warmupPhase: WarmupPhase.GROWING, channels: 150, lastConnectedAt: new Date() });
            await seed('15580700002', { warmupPhase: WarmupPhase.SESSION_ROTATED, lastChecked: ago(20) });
            stubTelegram(() => ids(150));
            await service.refillJoinQueue();
            const events: string[] = [];
            let finishJoin!: () => void;
            telegramService.tryJoiningChannel.mockImplementationOnce(async () => {
                events.push('turn:join_start');
                await new Promise<void>((resolve) => { finishJoin = resolve; });
                events.push('turn:join_end');
            });
            jest.spyOn(service as any, 'runHealthCheck').mockImplementation((async () => {
                events.push('reconnect');
                return { passed: true, performed: true, reason: 'ok' };
            }) as any);

            // Let the check finish its DB selection, so it is at the lane while the turn still holds it.
            let selected = false;
            const realSelect = (service as any).selectReconnectCandidates.bind(service);
            jest.spyOn(service as any, 'selectReconnectCandidates').mockImplementation((async (...args: unknown[]) => {
                const out = await realSelect(...args);
                selected = true;
                return out;
            }) as any);

            const round = (service as any).processJoinChannelSequentially();
            while (!events.includes('turn:join_start')) await new Promise((r) => setImmediate(r));
            const check = service.runReconnectChecks();
            while (!selected) await new Promise((r) => setTimeout(r, 5));
            for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
            expect(events).toEqual(['turn:join_start']);
            finishJoin();
            await round;
            await check;

            expect(events).toEqual(['turn:join_start', 'turn:join_end', 'reconnect']);
        });

        it('newest run wins: an old run stops between accounts, then the new run takes a fresh due list', async () => {
            await seed('15580800001', { warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(9) });
            await seed('15580800002', { warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(8) });
            await seed('15580800003', { warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(7) });
            let release!: () => void;
            let started = false;
            const events: string[] = [];
            const spy = jest.spyOn(service as any, 'runHealthCheck').mockImplementation((async (mobile: string) => {
                events.push(`start:${mobile}`);
                if (!started) {
                    started = true;
                    await new Promise<void>((resolve) => { release = resolve; });
                }
                // A real check stamps the connect, so the fresh list no longer holds it.
                await BufferClientModel.collection.updateOne({ mobile }, { $set: { lastConnectedAt: new Date() } });
                events.push(`end:${mobile}`);
                return { passed: true, performed: true, reason: 'ok' };
            }) as any);
            jest.spyOn(service as any, 'reconnectQuotaFor').mockReturnValue(3);

            const first = service.runReconnectChecks();
            while (!started) await new Promise((r) => setTimeout(r, 5));
            const second = service.runReconnectChecks();
            for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
            // The old run is mid-connect: it is not cut, and the new run has not connected anything.
            expect(events).toEqual(['start:15580800001']);
            release();
            const [oldOut, newOut] = await Promise.all([first, second]);

            expect(oldOut).toEqual(expect.objectContaining({ due: 3, connected: 1, reason: 'superseded' }));
            expect(newOut).toEqual(expect.objectContaining({ due: 2, connected: 2, reason: 'list_end' }));
            expect(events).toEqual([
                'start:15580800001', 'end:15580800001',
                'start:15580800002', 'end:15580800002',
                'start:15580800003', 'end:15580800003',
            ]);
            expect(spy).toHaveBeenCalledTimes(3);
            const runs = line('reconnect-check kind=run');
            expect(runs).toHaveLength(2);
            expect(runs[0]).toMatch(/^reconnect-check kind=run pool=buffer population=3 due=3 quota=3 connected=1 failed=0 skipped=0 oldestDays=9\.0 elapsedS=\d+ reason=superseded$/);
            expect(runs[1]).toContain('due=2 quota=3 connected=2 failed=0 skipped=0');
            expect(runs[1]).toContain('reason=list_end');
        });

        it('stops at the time limit between accounts and logs the summary', async () => {
            for (let i = 0; i < 5; i++) await seed(`1558082000${i}`, { warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(7 + i) });
            const spy = jest.spyOn(service as any, 'runHealthCheck').mockImplementation((async () => {
                await new Promise((r) => setTimeout(r, 40));
                return { passed: false, performed: true, reason: 'timeout' };
            }) as any);

            const out = await service.runReconnectChecks({ ...BUFFER_RECONNECT_RUN, timeLimitMs: 30 });

            // The first check runs to its end (never cut mid-connect); the limit stops the run before the second.
            expect(spy).toHaveBeenCalledTimes(1);
            expect(out).toEqual(expect.objectContaining({ due: 5, connected: 0, failed: 1, skipped: 0, reason: 'time_limit' }));
            const runs = line('reconnect-check kind=run');
            expect(runs).toHaveLength(1);
            expect(runs[0]).toContain('connected=0 failed=1 skipped=0');
            expect(runs[0]).toContain('reason=time_limit');
        });

        it('logs the summary with reason=quota when the quota is reached first', async () => {
            for (let i = 0; i < 3; i++) await seed(`1558083000${i}`, { warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(7 + i) });
            jest.spyOn(service as any, 'runHealthCheck').mockResolvedValue({ passed: true, performed: true, reason: 'ok' });
            jest.spyOn(service as any, 'reconnectQuotaFor').mockReturnValue(2);

            const out = await service.runReconnectChecks(BUFFER_RECONNECT_RUN);

            expect(out).toEqual(expect.objectContaining({ connected: 2, reason: 'quota' }));
            expect(line('reconnect-check kind=run')[0]).toContain('reason=quota');
        });

        it('clears the guard when a run throws, so the next hour still runs', async () => {
            await seed('15580810001', { warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(9) });
            const select = jest.spyOn(service as any, 'selectReconnectCandidates').mockRejectedValueOnce(new Error('db down'));
            await expect(service.runReconnectChecks()).rejects.toThrow('db down');
            select.mockRestore();
            const spy = jest.spyOn(service as any, 'runHealthCheck').mockResolvedValue({ passed: true, performed: true, reason: 'ok' });

            await service.runReconnectChecks();

            expect(spy).toHaveBeenCalledTimes(1);
            expect(line('reconnect-check kind=skip')).toHaveLength(0);
            // The failed run still logged its summary.
            expect(line('reconnect-check kind=run')[0]).toContain('reason=error');
        });
    });

    describe('reconnect pace', () => {
        it('quota = max(population / 144 h, due / 12 h), capped at 7 per run (fits the hour)', () => {
            expect(reconnectQuota(605, 0)).toBe(5);
            expect(reconnectQuota(315, 0)).toBe(3);
            expect(reconnectQuota(605, 60)).toBe(5);
            expect(reconnectQuota(605, 190)).toBe(7);
            expect(reconnectQuota(605, 1000)).toBe(7);
            expect(RECONNECT_MAX_PER_RUN).toBe(7);
            // Measured 2026-12-04: each check waits ~7.5 min for a join turn; 7 x 7.5 = 52.5 min < 55.
            expect(RECONNECT_MAX_PER_RUN * 7.5).toBeLessThanOrEqual(55);
            expect(RECONNECT_DUE_MS).toBe(6 * DAY);
        });

        it('buffer: every 4 h, 4x the cap, quota scaled to the 4 h window, time limit under 4 h', () => {
            expect(BUFFER_RECONNECT_WINDOW_HOURS).toBe(4);
            expect(BUFFER_RECONNECT_MAX_PER_RUN).toBe(80);
            expect(BUFFER_RECONNECT_TIME_LIMIT_MS).toBe((3 * 60 + 50) * 60 * 1000);
            expect(BUFFER_RECONNECT_TIME_LIMIT_MS).toBeLessThan(4 * 60 * 60 * 1000);
            const q = (pop: number, due: number) => reconnectQuota(pop, due, BUFFER_RECONNECT_MAX_PER_RUN, BUFFER_RECONNECT_WINDOW_HOURS);
            expect(q(605, 0)).toBe(17); // 605 x 4 / 144
            expect(q(605, 60)).toBe(20); // 60 x 4 / 12
            expect(q(605, 1000)).toBe(80);
        });

        it('a buffer run sizes its quota from BUFFER_RECONNECT_RUN', async () => {
            const ago = (days: number) => new Date(Date.now() - days * DAY);
            for (let i = 0; i < 30; i++) await BufferClientModel.collection.insertOne({ ...makeBufferClientData({ mobile: `1558091${String(i).padStart(4, '0')}`, status: 'active', clientId: 'test-client-1' }), warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(8) } as any);
            jest.spyOn(service as any, 'runHealthCheck').mockResolvedValue({ passed: true, performed: true, reason: 'ok' });

            const out = await service.runReconnectChecks(BUFFER_RECONNECT_RUN);

            // max(ceil(30 x 4 / 144), ceil(30 x 4 / 12)) = 10; the hourly default would be 3.
            expect(out).toEqual(expect.objectContaining({ population: 30, due: 30, quota: 10, connected: 10, reason: 'quota' }));
        });

        it('the run uses that capped quota', async () => {
            const ago = (days: number) => new Date(Date.now() - days * DAY);
            for (let i = 0; i < 200; i++) await BufferClientModel.collection.insertOne({ ...makeBufferClientData({ mobile: `1558090${String(i).padStart(4, '0')}`, status: 'active', clientId: 'test-client-1' }), warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(8) } as any);
            const spy = jest.spyOn(service as any, 'runHealthCheck').mockResolvedValue({ passed: true, performed: true, reason: 'ok' });

            const out = await service.runReconnectChecks();

            expect(out).toEqual(expect.objectContaining({ population: 200, due: 200, quota: 7, connected: 7 }));
            expect(spy).toHaveBeenCalledTimes(7);
        });

        it.each([605, 315])('hourly oldest-first runs at that pace connect all %i entries within 7 days, from any start', (N) => {
            // N entries with last connects spread over the past 30 days (worst case: all overdue).
            const HOUR = 60 * 60 * 1000;
            let now = 0;
            const last = Array.from({ length: N }, (_, i) => now - ((i * 30 * DAY) / N));
            let worstAfterBacklog = 0;
            for (let hour = 0; hour < 24 * 28; hour++) {
                now += HOUR;
                const due = last.map((t, i) => ({ t, i })).filter((e) => now - e.t >= RECONNECT_DUE_MS).sort((a, b) => a.t - b.t);
                const quota = reconnectQuota(N, due.length);
                for (const e of due.slice(0, quota)) last[e.i] = now;
                if (hour >= 24 * 14) worstAfterBacklog = Math.max(worstAfterBacklog, ...last.map((t) => now - t));
            }
            expect(worstAfterBacklog).toBeLessThan(7 * DAY);
        });
    });
});
