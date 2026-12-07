import { PromoteClientService } from '../../promote-clients/promote-client.service';
import { BufferClientService } from '../../buffer-clients/buffer-client.service';
import { WarmupPhase } from '../base-client.service';
import { connectionManager } from '../../Telegram/utils/connection-manager';
import * as channelInfoModule from '../../../utils/telegram-utils/channelinfo';
import { CHANNEL_SUPPLY } from '../channel-supply';

jest.mock('telegram/Helpers', () => {
    const actual = jest.requireActual('telegram/Helpers');
    return { ...actual, sleep: jest.fn(() => Promise.resolve()) };
});
jest.mock('../../../utils/fetchWithTimeout', () => ({ fetchWithTimeout: jest.fn(() => Promise.resolve({ ok: true })) }));
jest.mock('../../../utils/logbots', () => ({ notifbot: jest.fn(() => 'https://example.test/mock-bot') }));

const DAY = 24 * 60 * 60 * 1000;
const RUNTIME = WarmupPhase.SESSION_ROTATED;

function chain(result: () => any) {
    const c: any = { sort: jest.fn().mockReturnThis(), limit: jest.fn().mockReturnThis(), lean: jest.fn().mockReturnThis(), exec: jest.fn(async () => result()) };
    return c;
}

interface Harness {
    svc: any;
    find: jest.Mock;
    healthFind: jest.Mock;
    active: { countLowTryChannels: jest.Mock; getChannelSupplyCandidates: jest.Mock; getActiveChannels: jest.Mock; findOne: jest.Mock; runtimeShortlist: jest.Mock };
    logs: string[];
}

function makePromote(docs: any[], opts: { health?: any[] | Error; lowTry?: number | ((ids: string[]) => number) } = {}): Harness {
    const healthFind = jest.fn(() => ({
        toArray: async () => {
            if (opts.health instanceof Error) throw opts.health;
            return opts.health ?? [];
        },
    }));
    const find = jest.fn(() => chain(() => docs));
    const model: any = {
        find,
        findOne: jest.fn((query: { mobile: string }) => ({
            lean: () => ({ exec: async () => docs.find((doc) => doc.mobile === query.mobile) ?? null }),
        })),
        findOneAndUpdate: jest.fn(async () => ({ channels: 300 })),
        updateOne: jest.fn(async () => ({})),
        db: { collection: jest.fn((name: string) => (name === 'accountHealth' ? { find: healthFind } : name === 'clientChannels' ? { find: () => ({ toArray: async () => [] }) } : { find: jest.fn() })) },
    };
    const active = {
        countLowTryChannels: jest.fn(async (ids: string[]) => (typeof opts.lowTry === 'function' ? opts.lowTry(ids) : opts.lowTry ?? 0)),
        getChannelSupplyCandidates: jest.fn(async (limit: number) => {
            const channels = [
                { channelId: 'strong-1', username: 'strong_one', canSendMsgs: true },
                ...Array.from({ length: Math.max(0, limit - 1) }, (_, i) => ({ channelId: `new-${i}`, username: `new_${i}x`, canSendMsgs: true })),
            ].slice(0, limit);
            return { channels, rejoin: Math.min(1, limit), untried: Math.max(0, channels.length - 1) };
        }),
        getActiveChannels: jest.fn(async () => [{ channelId: 'warm-1', username: 'warm_one', canSendMsgs: true }]),
        runtimeShortlist: jest.fn(async (ids: string[]) => ({ ids, floor: 0 })),
        findOne: jest.fn(async () => null),
    };
    const svc: any = new PromoteClientService(
        model,
        { hasActiveClientSetup: jest.fn(() => false), tryJoiningChannel: jest.fn(async () => undefined), getChannelInfo: jest.fn(async () => ({ ids: [] })) } as any,
        { findByMobileAnyStatus: jest.fn(async () => []) } as any,
        active as any,
        { findAll: jest.fn().mockResolvedValue([]) } as any,
        { getActiveChannels: jest.fn().mockResolvedValue([]) } as any,
        { findAll: jest.fn().mockResolvedValue([]) } as any,
        {} as any,
        { sendMessageByCategory: jest.fn() } as any,
    );
    jest.spyOn(svc, 'parkedSessionVerdict').mockResolvedValue({ busy: false });
    jest.spyOn(svc, 'update').mockResolvedValue({});
    jest.spyOn(svc, 'createTimeout').mockImplementation(() => 1 as any);
    jest.spyOn(svc, 'getPendingJoinRequestChannelIds').mockResolvedValue(['pending-1']);
    // Select is DB only (owner 2026-12-02): supply is decided at each account's round turn. These tests
    // check what each sender ends up with, so the select entry points also run every queued turn start
    // (round order) before they return.
    for (const name of ['refillJoinQueue', 'joinchannelForPromoteClients', 'joinSweepAccounts']) {
        const select = svc[name].bind(svc);
        svc[name] = async (...args: unknown[]) => {
            const out = await select(...args);
            for (const mobile of svc.orderJoinRound([...svc.joinChannelMap.keys()])) {
                if (svc.joinChannelMap.get(mobile)?.length === 0) await svc.prepareJoinTurn(mobile);
            }
            return out;
        };
    }
    const logs: string[] = [];
    for (const level of ['log', 'warn', 'debug', 'error'] as const) {
        jest.spyOn(svc.logger, level).mockImplementation((msg: unknown) => { logs.push(String(msg)); });
    }
    return { svc, find, healthFind, active, logs };
}

const runtimeDoc = (mobile: string, extra: Record<string, unknown> = {}) => ({ mobile, status: 'active', warmupPhase: RUNTIME, channels: 260, ...extra });
const pool = (n: number, extra: Record<string, unknown> = {}) => ({
    ids: Array.from({ length: n }, (_, i) => `pool-${i}`), canSendFalseCount: 0, canSendFalseChats: [], chatsArrayLength: n, ...extra,
});

describe('channel supply in the promote join sweep', () => {
    beforeEach(() => {
        jest.spyOn(connectionManager, 'getClient').mockResolvedValue({ client: {} } as any);
        jest.spyOn(connectionManager, 'unregisterClient').mockResolvedValue();
    });
    afterEach(() => {
        jest.restoreAllMocks();
    });
    afterAll(async () => {
        await connectionManager.shutdown();
    });

    it('selection includes runtime promote mobiles (session_rotated at or above the floor); buffer selection does not', () => {
        const { svc } = makePromote([]);
        const filter = svc.getJoinCapacityEligibilityFilter();
        // The chat ceiling is checked on the live chat count (chatsArrayLength), never on stored sendable channels.
        expect(filter.$or).toContainEqual({ warmupPhase: RUNTIME, channels: { $gte: 230 } });
        const buffer: any = new BufferClientService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
        expect(JSON.stringify(buffer.getJoinCapacityEligibilityFilter())).not.toContain(`"$gte":${buffer.operationalFloor}`);
    });

    it('runtime senders above channelTarget (350) stay eligible: the target caps growing accounts only', async () => {
        const { svc, find } = makePromote([]);
        const filter = svc.getJoinCapacityEligibilityFilter();
        expect(filter.$or).toContainEqual({ warmupPhase: WarmupPhase.GROWING, channels: { $lt: 350 } });
        await svc.refillJoinQueue();
        await svc.joinSweepAccounts(undefined, new Set(), new Set());
        const queries = find.mock.calls.map((c: any[]) => c[0]).filter((q: any) => q && q.$or);
        expect(queries.length).toBeGreaterThanOrEqual(2);
        for (const q of queries) expect(q.channels).toBeUndefined();
        const buffer: any = new BufferClientService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
        expect(buffer.getJoinCapacityEligibilityFilter().$or).toContainEqual({ warmupPhase: WarmupPhase.GROWING, channels: { $lt: 200 } });
    });

    it('a runtime mobile with 3 low-try channels gets supply channels up to the target, rejoins first', async () => {
        const { svc, active, logs } = makePromote([runtimeDoc('919000000001')], { lowTry: 3 });
        jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue(pool(260) as any);

        const added = await svc.refillJoinQueue();

        expect(added).toBe(1);
        const need = CHANNEL_SUPPLY.TARGET_LOW_TRY - 3;
        expect(active.getChannelSupplyCandidates).toHaveBeenCalledWith(need, expect.arrayContaining(['pool-0', 'pool-259', 'pending-1']));
        const queued = svc.joinChannelMap.get('919000000001');
        expect(queued).toHaveLength(need);
        expect(queued[0].channelId).toBe('strong-1');
        expect(logs).toContainEqual(expect.stringMatching(/^\[channel-supply\] kind=join pool=promote mobile=••••0001 lowTry=3 need=17 rejoin=1 untried=16 queued=17$/));
        expect(active.getActiveChannels).not.toHaveBeenCalled();
    });

    it.each(['refill', 'sweep'])('a pool above the runtime shortlist (300) counts stock inside the shortlist and supplies only channels that enter it (%s)', async (path) => {
        const idx = (id: string) => Number(id.split('-')[1]);
        const { svc, active } = makePromote([runtimeDoc('919000000030', { channels: 320 })], {
            lowTry: (ids) => ids.filter((id) => idx(id) >= 300).length,
        });
        active.runtimeShortlist.mockImplementation(async (ids: string[], size: number) => ({ ids: ids.filter((id) => idx(id) < size), floor: 900 }));
        jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue(pool(320) as any);

        if (path === 'refill') await svc.refillJoinQueue();
        else await svc.joinSweepAccounts(undefined, new Set(), new Set());

        expect(active.runtimeShortlist).toHaveBeenCalledWith(expect.arrayContaining(['pool-0', 'pool-319']), 300);
        expect(active.countLowTryChannels).toHaveBeenCalledWith(expect.not.arrayContaining(['pool-300']));
        expect(active.getChannelSupplyCandidates).toHaveBeenCalledWith(20, expect.arrayContaining(['pool-319']), expect.any(Number), 901);
    });

    it('a pool that stays inside the shortlist after the top-up skips the shortlist read', async () => {
        const { svc, active } = makePromote([runtimeDoc('919000000031')], { lowTry: 0 });
        jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue(pool(280) as any);

        await svc.refillJoinQueue();

        expect(active.runtimeShortlist).not.toHaveBeenCalled();
        expect(active.getChannelSupplyCandidates).toHaveBeenCalledWith(20, expect.any(Array));
    });

    it('a pool the top-up would push past the shortlist (exactly 300) supplies only channels that beat rank 300 - need', async () => {
        const { svc, active } = makePromote([runtimeDoc('919000000032')], { lowTry: 0 });
        active.runtimeShortlist.mockImplementation(async (ids: string[], size: number) => ({ ids: ids.slice(0, size), floor: ids.length > size ? 700 : 0 }));
        jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue(pool(300) as any);

        await svc.refillJoinQueue();

        expect(active.runtimeShortlist).toHaveBeenCalledWith(expect.any(Array), 280);
        expect(active.getChannelSupplyCandidates).toHaveBeenCalledWith(20, expect.any(Array), expect.any(Number), 701);
    });

    it('a supply marker never outlives its queue: refresh eviction and an ordinary queue replacement clear it', async () => {
        const { svc } = makePromote([]);
        const ch = [{ channelId: 'x1', username: 'chan_x1', canSendMsgs: true }];
        svc.supplyMobiles.add('919000000033');
        svc.joinChannelMap.set('919000000033', ch);
        await svc.prepareJoinChannelRefresh(false);
        expect(svc.supplyMobiles.has('919000000033')).toBe(false);

        svc.supplyMobiles.add('919000000034');
        svc.joinChannelMap.set('919000000034', ch);
        svc.safeSetJoinChannelMap('919000000034', ch);
        expect(svc.supplyMobiles.has('919000000034')).toBe(false);
    });

    it('the sweep path queues supply too', async () => {
        const { svc } = makePromote([runtimeDoc('919000000002')], { lowTry: 0 });
        jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue(pool(240) as any);

        await svc.joinSweepAccounts(undefined, new Set(), new Set());

        expect(svc.joinChannelMap.get('919000000002')).toHaveLength(CHANNEL_SUPPLY.TARGET_LOW_TRY);
    });

    it('a stocked pool is skipped and not connected again within the recheck window', async () => {
        const { svc, logs } = makePromote([runtimeDoc('919000000003')], { lowTry: CHANNEL_SUPPLY.MIN_LOW_TRY });
        jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue(pool(260) as any);

        // Queued at select (1, DB only); its turn connects once and skips it as stocked.
        expect(await svc.refillJoinQueue()).toBe(1);
        expect(svc.joinChannelMap.has('919000000003')).toBe(false);
        expect(logs).toContainEqual(expect.stringMatching(/^\[channel-supply\] kind=skip pool=promote mobile=••••0003 reason=stocked lowTry=10$/));
        expect(connectionManager.getClient).toHaveBeenCalledTimes(1);

        await svc.refillJoinQueue();
        expect(connectionManager.getClient).toHaveBeenCalledTimes(1);

        svc.supplyBackoffUntil.set('919000000003', Date.now() - 1);
        await svc.refillJoinQueue();
        expect(connectionManager.getClient).toHaveBeenCalledTimes(2);
    });

    it('a harsh or limited mobile never connects for supply; a healthy one does', async () => {
        const now = Date.now();
        const { svc, logs } = makePromote(
            [runtimeDoc('919000000004'), runtimeDoc('919000000005'), runtimeDoc('919000000006')],
            {
                lowTry: 0,
                health: [
                    { _id: '919000000004', spamStatus: 'harsh', verdictAt: new Date(now - DAY) },
                    { _id: '+919000000005', spamStatus: 'limited', limitedUntil: new Date(now + DAY) },
                ],
            },
        );
        jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue(pool(260) as any);

        await svc.refillJoinQueue();

        expect((connectionManager.getClient as jest.Mock).mock.calls.map((c) => c[0])).toEqual(['919000000006']);
        expect(logs).toContainEqual(expect.stringMatching(/kind=skip pool=promote mobile=••••0004 reason=harsh$/));
        expect(logs).toContainEqual(expect.stringMatching(/kind=skip pool=promote mobile=••••0005 reason=limited$/));
    });

    it('a recovery account that reaches the floor at its turn gets supply only past the health gate (harsh: none)', async () => {
        const now = Date.now();
        const { svc, logs, active } = makePromote([runtimeDoc('919000000014', { channels: 100 })], {
            lowTry: 0,
            health: [{ _id: '919000000014', spamStatus: 'harsh', verdictAt: new Date(now - DAY) }],
        });
        jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue(pool(260) as any);

        await svc.refillJoinQueue();

        expect(svc.joinChannelMap.has('919000000014')).toBe(false);
        expect(active.getChannelSupplyCandidates).not.toHaveBeenCalled();
        expect(logs).toContainEqual(expect.stringMatching(/kind=skip pool=promote mobile=••••0014 reason=harsh$/));
    });

    it('an unreadable accountHealth skips supply mobiles (fail closed) but warming accounts still join', async () => {
        const warming = { mobile: '919000000008', status: 'active', warmupPhase: WarmupPhase.GROWING, channels: 50 };
        const { svc, logs } = makePromote([runtimeDoc('919000000007'), warming], { health: new Error('socket hang up') });
        jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue(pool(50) as any);

        await svc.refillJoinQueue();

        expect((connectionManager.getClient as jest.Mock).mock.calls.map((c) => c[0])).toEqual(['919000000008']);
        expect(logs).toContainEqual(expect.stringMatching(/kind=skip pool=promote mobile=••••0007 reason=health_unreadable$/));
        expect(svc.joinChannelMap.has('919000000008')).toBe(true);
    });

    it('stays inside the daily join cap', async () => {
        const { svc, active } = makePromote([runtimeDoc('919000000009')], { lowTry: 0 });
        jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue(pool(260) as any);
        for (let i = 0; i < svc.config.maxChannelJoinsPerDay - 4; i++) svc.incrementDailyJoinCount('919000000009');

        await svc.refillJoinQueue();

        expect(active.getChannelSupplyCandidates).toHaveBeenCalledWith(4, expect.any(Array));
    });

    it('a failed candidate query skips that mobile with a reason and does not throw', async () => {
        const { svc, active, logs } = makePromote([runtimeDoc('919000000010')], { lowTry: 0 });
        active.getChannelSupplyCandidates.mockRejectedValue(new Error('lookup failed'));
        jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue(pool(260) as any);

        await expect(svc.refillJoinQueue()).resolves.toBe(1);
        expect(svc.joinChannelMap.has('919000000010')).toBe(false);
        expect(logs).toContainEqual(expect.stringMatching(/kind=skip pool=promote mobile=••••0010 reason=candidates_failed error=lookup failed$/));
    });

    it('a round rechecks supply health before joining: a newly harsh or unreadable sender is dropped, others still join', async () => {
        const { svc, logs, healthFind } = makePromote([], {
            health: [{ _id: '919000000021', spamStatus: 'harsh', verdictAt: new Date(Date.now() - DAY) }],
        });
        const two = (p: string) => [
            { channelId: `${p}1`, username: `chan_${p}1`, canSendMsgs: true },
            { channelId: `${p}2`, username: `chan_${p}2`, canSendMsgs: true },
        ];
        svc.supplyMobiles.add('919000000021');
        svc.joinChannelMap.set('919000000021', two('h'));
        svc.joinChannelMap.set('919000000022', two('w'));

        await svc.processJoinChannelSequentially();

        expect(healthFind).toHaveBeenCalledTimes(1);
        expect(logs).toContainEqual('[channel-supply] kind=skip pool=promote mobile=••••0021 reason=harsh stage=round');
        expect(svc.joinChannelMap.has('919000000021')).toBe(false);
        expect(svc.supplyMobiles.has('919000000021')).toBe(false);
        expect(logs).toContainEqual(expect.stringMatching(/^••••0022 joining @chan_w1/));
        expect(logs.some((l) => /^••••0021 joining/.test(l))).toBe(false);
    });

    it('a round with unreadable accountHealth drops queued supply (fail closed), not warming joins', async () => {
        const { svc, logs } = makePromote([], { health: new Error('mongo down') });
        svc.supplyMobiles.add('919000000023');
        svc.joinChannelMap.set('919000000023', [{ channelId: 's1', username: 'chan_s1', canSendMsgs: true }]);
        svc.joinChannelMap.set('919000000024', [{ channelId: 'w1', username: 'chan_w1', canSendMsgs: true }]);

        await svc.processJoinChannelSequentially();

        expect(logs).toContainEqual('[channel-supply] kind=skip pool=promote mobile=••••0023 reason=health_unreadable stage=round');
        expect(logs).toContainEqual(expect.stringMatching(/^••••0024 joining @chan_w1/));
        expect(logs.some((l) => /^••••0023 joining/.test(l))).toBe(false);
    });

    it('F1: a legacy mobile that canonicalizeMobile rejects does not break the refill; the others still get supply', async () => {
        const { svc } = makePromote([runtimeDoc('9001'), runtimeDoc('919000000040')], { lowTry: 0 });
        jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue(pool(260) as any);

        await expect(svc.refillJoinQueue()).resolves.toBeGreaterThanOrEqual(1);
        expect(svc.joinChannelMap.get('919000000040')).toHaveLength(20);
    });

    it.each([
        ['chat_ceiling', (h: any) => jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue(pool(260, { chatsArrayLength: 495 }) as any)],
        ['no_candidates', (h: any) => { h.active.getChannelSupplyCandidates.mockResolvedValue({ channels: [], rejoin: 0, untried: 0 }); }],
        ['candidates_failed', (h: any) => { h.active.getChannelSupplyCandidates.mockRejectedValue(new Error('x')); }],
        ['error', (h: any) => { h.active.countLowTryChannels.mockRejectedValue(new Error('ci down')); }],
    ])('F2: a %s skip backs the sender off: the next run does not connect it', async (reason, arrange) => {
        const h = makePromote([runtimeDoc('919000000041')], { lowTry: 0 });
        jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue(pool(260) as any);
        arrange(h);

        await h.svc.refillJoinQueue();
        expect(h.logs).toContainEqual(expect.stringMatching(new RegExp(`kind=skip pool=promote mobile=••••0041 reason=${reason}`)));
        expect(h.svc.supplyBackoffUntil.get('919000000041')).toBeGreaterThan(Date.now());
        const connects = (connectionManager.getClient as jest.Mock).mock.calls.length;

        await h.svc.refillJoinQueue();
        expect((connectionManager.getClient as jest.Mock).mock.calls.length).toBe(connects);
    });

    it('F4: warming accounts keep their slots ahead of the supply share', async () => {
        const docs = [
            runtimeDoc('919000000050'), runtimeDoc('919000000051'),
            { mobile: '919000000060', status: 'active', warmupPhase: WarmupPhase.GROWING, channels: 50 },
            { mobile: '919000000061', status: 'active', warmupPhase: WarmupPhase.GROWING, channels: 60 },
        ];
        const { svc } = makePromote(docs);
        const ordered = (await svc.findPrioritizedJoinCandidates({}, 4)).map((d: any) => d.mobile);
        // Warming closest to the floor first (60 channels before 50), then supply.
        expect(ordered).toEqual(['919000000061', '919000000060', '919000000050', '919000000051']);
    });

    it('F6: one selection gives each rejoin channel to at most 2 senders', async () => {
        const { svc, active } = makePromote([runtimeDoc('919000000070'), runtimeDoc('919000000071'), runtimeDoc('919000000072')], { lowTry: 0 });
        jest.spyOn(channelInfoModule, 'channelInfo').mockResolvedValue(pool(260) as any);

        await svc.refillJoinQueue();

        const notIds = active.getChannelSupplyCandidates.mock.calls.map((c: any[]) => c[1] as string[]);
        expect(notIds).toHaveLength(3);
        expect(notIds[0]).not.toContain('strong-1');
        expect(notIds[1]).not.toContain('strong-1');
        expect(notIds[2]).toContain('strong-1');
    });

    it('a round logs joins per supply mobile', async () => {
        const { svc, logs } = makePromote([]);
        svc.supplyMobiles.add('919000000011');
        svc.joinChannelMap.set('919000000011', [
            { channelId: 'a1', username: 'chan_a1', canSendMsgs: true },
            { channelId: 'a2', username: 'chan_a2', canSendMsgs: true },
        ]);

        await svc.processJoinChannelSequentially();

        expect(logs).toContainEqual(expect.stringMatching(/^\[channel-supply\] kind=joined pool=promote mobile=••••0011 joined=2 left=0$/));
    });

    it('the round summary counts the supply decisions made at the turns', async () => {
        const { svc, logs } = makePromote([runtimeDoc('919000000012'), runtimeDoc('919000000013')], {
            lowTry: (ids: string[]) => (ids.length === 260 ? 0 : 15),
        });
        jest.spyOn(channelInfoModule, 'channelInfo')
            .mockResolvedValueOnce(pool(260) as any)
            .mockResolvedValueOnce(pool(250) as any);

        await svc.refillJoinQueue();
        expect(logs.filter((l) => l.includes('kind=summary'))).toEqual([]);
        await svc.processJoinChannelSequentially();

        expect(logs).toContainEqual(expect.stringMatching(/^\[channel-supply\] kind=summary pool=promote source=round join=1 channels=20 rejoin=1 skip=stocked:1$/));
    });
});
