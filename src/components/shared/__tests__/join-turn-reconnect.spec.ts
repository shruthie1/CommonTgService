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
import { WarmupPhase, reconnectQuota, RECONNECT_DUE_MS, RECONNECT_MAX_PER_RUN } from '../base-client.service';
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
            { search: jest.fn(async () => []), update: jest.fn(async () => 1) } as any,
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

        it('skips a run while the previous run in this process is still running, then runs again once it ends', async () => {
            await seed('15580800001', { warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(9) });
            await seed('15580800002', { warmupPhase: WarmupPhase.GROWING, lastConnectedAt: ago(8) });
            let release!: () => void;
            let started = false;
            const spy = jest.spyOn(service as any, 'runHealthCheck').mockImplementation((async () => {
                if (!started) {
                    started = true;
                    await new Promise<void>((resolve) => { release = resolve; });
                }
                return { passed: true, performed: true, reason: 'ok' };
            }) as any);
            jest.spyOn(service as any, 'reconnectQuotaFor').mockReturnValue(1);

            const first = service.runReconnectChecks();
            while (!started) await new Promise((r) => setTimeout(r, 5));
            const second = await service.runReconnectChecks();

            expect(second).toEqual({ population: 0, due: 0, quota: 0, connected: 0, skipped: 0 });
            expect(line('reconnect-check kind=skip')).toEqual(['reconnect-check kind=skip pool=buffer reason=running']);
            expect(spy).toHaveBeenCalledTimes(1);

            release();
            await first;
            expect(line('reconnect-check kind=run')).toHaveLength(1);

            // The guard clears when the run ends: the next hour runs normally.
            await service.runReconnectChecks();
            expect(spy).toHaveBeenCalledTimes(2);
            expect(line('reconnect-check kind=run')).toHaveLength(2);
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
