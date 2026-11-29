import * as telegramHelpers from 'telegram/Helpers';
import * as utils from '../utils';
import { AppService } from '../app.service';
import { sendBotNotice } from '../utils/bot-notice';

jest.mock('../utils/bot-notice', () => ({ sendBotNotice: jest.fn().mockResolvedValue({ sent: true }) }));
jest.mock('../utils/notice-digest', () => ({
  ...jest.requireActual('../utils/notice-digest'),
  pushDigestEntries: jest.fn().mockResolvedValue(true),
}));
jest.mock('../utils/redisClient', () => ({ RedisClient: { getClient: jest.fn(() => ({})) } }));

const DAY = 24 * 60 * 60 * 1000;
const notice = sendBotNotice as jest.Mock;
const ch = (id: string) => ({ channelId: id, username: `u_${id}` });
const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}-${i}`);

/** tg-aut mains get channel supply in the UMS join cycle (AppService.joinchannelForClients). */
describe('AppService main channel supply', () => {
  const fetchSpy = jest.spyOn(utils, 'fetchWithTimeout');
  const sleepSpy = jest.spyOn(telegramHelpers, 'sleep');

  beforeEach(() => {
    jest.clearAllMocks();
    notice.mockResolvedValue({ sent: true });
    sleepSpy.mockResolvedValue(undefined);
  });

  function makeService(opts: {
    clients: Array<Record<string, unknown>>;
    lowTry?: number | Error;
    health?: Array<Record<string, unknown>> | Error;
    supply?: { channels: unknown[]; rejoin: number; untried: number };
  }): any {
    const supply = opts.supply ?? { channels: [ch('strong-1'), ...ids('new', 16).map(ch)], rejoin: 1, untried: 16 };
    const find = jest.fn(() => ({
      toArray: async () => {
        if (opts.health instanceof Error) throw opts.health;
        return opts.health ?? [];
      },
    }));
    return Object.assign(Object.create(AppService.prototype), {
      clientService: { findAll: jest.fn().mockResolvedValue(opts.clients) },
      activeChannelsService: {
        getActiveChannels: jest.fn(async (limit: number) => ids('fill', limit).map(ch)),
        countLowTryChannels: jest.fn(async () => {
          if (opts.lowTry instanceof Error) throw opts.lowTry;
          return opts.lowTry ?? 3;
        }),
        getChannelSupplyCandidates: jest.fn(async (limit: number) => ({
          ...supply,
          channels: supply.channels.slice(0, limit),
          untried: Math.max(0, Math.min(limit, supply.channels.length) - supply.rejoin),
        })),
      },
      bufferClientService: { model: { db: { collection: jest.fn(() => ({ find })) } } },
      joinChannelMap: new Map(),
      joinClientIds: new Map(),
      mainSupplyToday: new Map(),
      mainSupplyQueued: new Map(),
      mainFloodUntil: new Map(),
      joinChannelQueue: jest.fn(),
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
  }

  const info = (canSend: number, chats = canSend) => ({
    data: { canSendTrueCount: canSend, ids: ids('pool', canSend), canSendFalseChats: [], chatsArrayLength: chats },
  });
  const main = (clientId: string, mobile: string) => ({ clientId, repl: `https://${clientId}.example`, mobile });
  const logs = (svc: any) => svc.logger.log.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.startsWith('[channel-supply]'));

  it('tops a main below 350 up with supply first, then fills the rest of the 25 with the old random pick', async () => {
    const svc = makeService({ clients: [main('a1', '919000000001')] });
    fetchSpy.mockResolvedValue(info(120) as any);

    await svc.joinchannelForClients();

    // Need is 17, but a main gets at most 5 supply channels per cycle.
    expect(svc.activeChannelsService.getChannelSupplyCandidates).toHaveBeenCalledWith(5, expect.arrayContaining(['pool-0', 'pool-119']));
    expect(svc.activeChannelsService.getActiveChannels).toHaveBeenCalledWith(20, 0, expect.arrayContaining(['pool-0', 'strong-1', 'new-3']));
    const queued = svc.joinChannelMap.get('https://a1.example').map((c: any) => c.channelId);
    expect(queued).toHaveLength(25);
    expect(queued[0]).toBe('strong-1');
    expect(queued.slice(5)).toEqual(ids('fill', 20));
    expect(notice.mock.calls[0][1].tables[0].rows).toEqual([['a1', 120, 25, 'joining']]);
    expect(logs(svc)).toContain('[channel-supply] kind=join pool=main client=a1 mobile=••••0001 lowTry=3 need=17 rejoin=1 untried=4 queued=5');
  });

  it('a main at 350 or more still gets supply (no random fill)', async () => {
    const svc = makeService({ clients: [main('a1', '919000000002')], lowTry: 0, supply: { channels: ids('new', 30).map(ch), rejoin: 0, untried: 30 } });
    fetchSpy.mockResolvedValue(info(400) as any);

    await svc.joinchannelForClients();

    expect(svc.activeChannelsService.getChannelSupplyCandidates).toHaveBeenCalledWith(5, expect.any(Array));
    expect(svc.activeChannelsService.getActiveChannels).not.toHaveBeenCalled();
    expect(svc.joinChannelMap.get('https://a1.example')).toHaveLength(5);
    expect(notice.mock.calls[0][1].tables[0].rows).toEqual([['a1', 400, 5, 'joining']]);
  });

  it('a stocked main gets no supply; the old fill is unchanged', async () => {
    const svc = makeService({ clients: [main('a1', '919000000003')], lowTry: 12 });
    fetchSpy.mockResolvedValue(info(120) as any);

    await svc.joinchannelForClients();

    expect(svc.activeChannelsService.getChannelSupplyCandidates).not.toHaveBeenCalled();
    expect(svc.activeChannelsService.getActiveChannels).toHaveBeenCalledWith(25, 0, expect.any(Array));
    expect(logs(svc)).toContain('[channel-supply] kind=skip pool=main client=a1 mobile=••••0003 reason=stocked lowTry=12');
  });

  it('a harsh or limited main gets no supply joins; an unhealthy main keeps the old fill', async () => {
    const now = Date.now();
    const svc = makeService({
      clients: [main('h1', '919000000004'), main('l1', '919000000005'), main('ok', '919000000006')],
      health: [
        { _id: '919000000004', spamStatus: 'harsh', verdictAt: new Date(now - DAY) },
        { _id: '+919000000005', spamStatus: 'limited', limitedUntil: new Date(now + DAY) },
      ],
    });
    fetchSpy.mockImplementation((async () => info(120)) as any);

    await svc.joinchannelForClients();

    expect(svc.activeChannelsService.getChannelSupplyCandidates).toHaveBeenCalledTimes(1);
    expect(logs(svc)).toEqual(expect.arrayContaining([
      '[channel-supply] kind=skip pool=main client=h1 mobile=••••0004 reason=harsh',
      '[channel-supply] kind=skip pool=main client=l1 mobile=••••0005 reason=limited',
    ]));
    expect(svc.joinChannelMap.get('https://h1.example')).toHaveLength(25);
    expect(svc.joinChannelMap.get('https://h1.example')[0].channelId).toBe('fill-0');
  });

  it('an unreadable accountHealth skips supply (fail closed) and keeps the old fill', async () => {
    const svc = makeService({ clients: [main('a1', '919000000007')], health: new Error('mongo down') });
    fetchSpy.mockResolvedValue(info(120) as any);

    await svc.joinchannelForClients();

    expect(svc.activeChannelsService.getChannelSupplyCandidates).not.toHaveBeenCalled();
    expect(svc.joinChannelMap.get('https://a1.example')).toHaveLength(25);
    expect(logs(svc)).toContain('[channel-supply] kind=skip pool=main client=a1 mobile=••••0007 reason=health_unreadable');
  });

  it('a failed low-try count skips supply and keeps the old fill', async () => {
    const svc = makeService({ clients: [main('a1', '919000000008')], lowTry: new Error('ci down') });
    fetchSpy.mockResolvedValue(info(120) as any);

    await svc.joinchannelForClients();

    expect(svc.joinChannelMap.get('https://a1.example')).toHaveLength(25);
    expect(logs(svc)).toContain('[channel-supply] kind=skip pool=main client=a1 mobile=••••0008 reason=error error=ci down');
  });

  it('caps supply at 25 channels per main per IST day across cycles', async () => {
    const svc = makeService({ clients: [main('a1', '919000000009')] });
    fetchSpy.mockResolvedValue(info(400) as any);

    for (let i = 0; i < 6; i++) await svc.joinchannelForClients();

    const calls = svc.activeChannelsService.getChannelSupplyCandidates.mock.calls.map((c: unknown[]) => c[0]);
    expect(calls).toEqual([5, 5, 5, 5, 5]);
    expect(logs(svc)).toContain('[channel-supply] kind=skip pool=main client=a1 mobile=••••0009 reason=daily_cap lowTry=3');
  });

  it('stays under the Telegram chat ceiling', async () => {
    const svc = makeService({ clients: [main('a1', '919000000010')] });
    fetchSpy.mockResolvedValue(info(400, 495) as any);

    await svc.joinchannelForClients();

    expect(svc.activeChannelsService.getChannelSupplyCandidates).not.toHaveBeenCalled();
    expect(logs(svc)).toContain('[channel-supply] kind=skip pool=main client=a1 mobile=••••0010 reason=chat_ceiling lowTry=3');
  });

  it('a failed random fill still queues the supply, and the day allowance counts only queued channels', async () => {
    const svc = makeService({ clients: [main('a1', '919000000012')] });
    svc.activeChannelsService.getActiveChannels.mockRejectedValue(new Error('fill down'));
    fetchSpy.mockResolvedValue(info(120) as any);

    await svc.joinchannelForClients();

    expect(svc.joinChannelMap.get('https://a1.example')).toHaveLength(5);
    const row = notice.mock.calls[0][1].tables[0].rows[0];
    expect(row[2]).toBe(5);
    expect(String(row[3])).toMatch(/^joining \(fill error: fill down\)$/);
    expect(svc.mainSupplyToday.get('919000000012').count).toBe(5);
  });

  it('never re-picks channels it queued for the same main in the last 7 days (tg-aut channelinfo lists sendable ids only)', async () => {
    const svc = makeService({ clients: [main('a1', '919000000013')] });
    fetchSpy.mockResolvedValue(info(400) as any);

    await svc.joinchannelForClients();
    await svc.joinchannelForClients();

    const second = svc.activeChannelsService.getChannelSupplyCandidates.mock.calls[1][1];
    expect(second).toEqual(expect.arrayContaining(['strong-1', 'new-0', 'new-3']));
  });

  it('supply plus the old fill never pass the chat ceiling (490)', async () => {
    const svc = makeService({ clients: [main('a1', '919000000014')] });
    fetchSpy.mockResolvedValue(info(200, 485) as any);

    await svc.joinchannelForClients();

    expect(svc.activeChannelsService.getChannelSupplyCandidates).toHaveBeenCalledWith(5, expect.any(Array));
    expect(svc.activeChannelsService.getActiveChannels).not.toHaveBeenCalled();
    expect(svc.joinChannelMap.get('https://a1.example')).toHaveLength(5);
  });

  it('the old fill alone also stops at the chat ceiling', async () => {
    const svc = makeService({ clients: [main('a1', '919000000015')], lowTry: 12 });
    fetchSpy.mockResolvedValue(info(200, 480) as any);

    await svc.joinchannelForClients();

    expect(svc.activeChannelsService.getActiveChannels).toHaveBeenCalledWith(10, 0, expect.any(Array));
  });

  it('the old fill also skips supply channels queued for that main in the last 7 days', async () => {
    const svc = makeService({ clients: [main('a1', '919000000016')] });
    fetchSpy.mockResolvedValue(info(120) as any);

    for (let i = 0; i < 6; i++) await svc.joinchannelForClients(); // 5 x 5 supply, then the day allowance is spent: fill only

    const fillCalls = svc.activeChannelsService.getActiveChannels.mock.calls;
    expect(fillCalls[fillCalls.length - 1][0]).toBe(25);
    expect(fillCalls[fillCalls.length - 1][2]).toEqual(expect.arrayContaining(['strong-1', 'new-3']));
  });

  it('works on the real tg-aut /channelinfo shape (sendable ids only, no canSendFalseChats): excludes pool + recent supply, counts all chats, replaces the queue', async () => {
    const svc = makeService({ clients: [main('a1', '919000000017')] });
    // tg-platform apps/tg-aut/src/channels/channel-ops.ts responseObj.
    const real = (sendable: number, unsendable: number) => ({
      data: { chatsArrayLength: sendable + unsendable, canSendTrueCount: sendable, canSendFalseCount: unsendable, ids: ids('pool', sendable), processedDialogs: sendable + unsendable + 40 },
    });
    fetchSpy.mockResolvedValue(real(400, 85) as any);

    await svc.joinchannelForClients();
    await svc.joinchannelForClients();

    const calls = svc.activeChannelsService.getChannelSupplyCandidates.mock.calls;
    expect(calls[0]).toEqual([5, expect.arrayContaining(['pool-0', 'pool-399'])]); // 490 - 485 chats
    expect(calls[0][1]).toHaveLength(400);
    // Second cycle replaces the queue (never stacks it) and skips the first cycle's supply ids.
    expect(calls[1][0]).toBe(5);
    expect(calls[1][1]).toEqual(expect.arrayContaining(['strong-1', 'new-3']));
    expect(svc.joinChannelMap.get('https://a1.example')).toHaveLength(5);
  });

  it('overlapping cycles (schedule + API) never run together, so the day allowance is charged once', async () => {
    const svc = makeService({ clients: [main('a1', '919000000018')], lowTry: 0, supply: { channels: ids('new', 30).map(ch), rejoin: 0, untried: 30 } });
    fetchSpy.mockResolvedValue(info(400) as any);

    const [first, second] = await Promise.all([svc.joinchannelForClients(), svc.joinchannelForClients()]);

    expect(first).toBe('Initiated Joining channels');
    expect(second).toBe('Join cycle already running');
    expect(svc.clientService.findAll).toHaveBeenCalledTimes(1);
    expect(svc.mainSupplyToday.get('919000000018').count).toBe(5);
    expect(notice).toHaveBeenCalledTimes(1);

    await expect(svc.joinchannelForClients()).resolves.toBe('Initiated Joining channels'); // released after the run
  });

  it('F3: a main gets at most 5 supply joins per cycle', async () => {
    const svc = makeService({ clients: [main('a1', '919000000080')], lowTry: 0, supply: { channels: ids('new', 30).map(ch), rejoin: 0, untried: 30 } });
    fetchSpy.mockResolvedValue(info(400) as any);

    await svc.joinchannelForClients();

    expect(svc.activeChannelsService.getChannelSupplyCandidates).toHaveBeenCalledWith(5, expect.any(Array));
    expect(svc.joinChannelMap.get('https://a1.example')).toHaveLength(5);
  });

  it('F3: a floodWait join response stops that main\'s queued joins and respects the wait in the next cycle', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const svc = makeService({ clients: [main('a1', '919000000081'), main('b1', '919000000082')] });
      svc.joinChannelQueue = AppService.prototype.joinChannelQueue;
      svc.digestJoinRows = jest.fn();
      svc.clearJoinChannelInterval = jest.fn();
      svc.mainFloodUntil = new Map();
      svc.joinChannelMap.set('https://a1.example', [ch('xchan1'), ch('xchan2'), ch('xchan3')]);
      svc.joinChannelMap.set('https://b1.example', [ch('ychan1'), ch('ychan2')]);
      svc.joinClientIds.set('https://a1.example', 'a1');
      svc.joinClientIds.set('https://b1.example', 'b1');
      fetchSpy.mockImplementation((async (url: string) => (url.startsWith('https://a1')
        ? { data: { result: { ok: false, floodWait: true, error: 'A wait of 600 seconds is required (caused by channels.JoinChannel)' } } }
        : { data: { result: { ok: true } } })) as any);

      svc.joinChannelQueue();
      await jest.advanceTimersByTimeAsync(3 * 60 * 1000);

      expect(svc.joinChannelMap.has('https://a1.example')).toBe(false);
      expect(svc.joinChannelMap.get('https://b1.example')).toHaveLength(1);
      expect(svc.logger.log.mock.calls.map((c: unknown[]) => String(c[0]))).toContain(
        '[channel-supply] kind=skip pool=main client=a1 reason=flood_wait waitSec=600 dropped=2',
      );
      expect(svc.mainFloodUntil.get('https://a1.example')).toBeGreaterThan(Date.now() + 590 * 1000);
      clearInterval(svc.joinChannelIntervalId);

      // Next cycle inside the wait: no joins queued for a1 at all.
      fetchSpy.mockResolvedValue(info(120) as any);
      svc.joinChannelQueue = jest.fn();
      await svc.joinchannelForClients();
      expect(svc.joinChannelMap.has('https://a1.example')).toBe(false);
      expect(svc.logger.log.mock.calls.map((c: unknown[]) => String(c[0]))).toContain(
        '[channel-supply] kind=skip pool=main client=a1 mobile=••••0081 reason=flood_wait',
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('F3: a queue tick never joins for a main inside its flood wait (a refill may have re-queued it)', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const svc = makeService({ clients: [] });
      svc.joinChannelQueue = AppService.prototype.joinChannelQueue;
      svc.digestJoinRows = jest.fn();
      svc.clearJoinChannelInterval = jest.fn();
      svc.mainFloodUntil.set('https://a1.example', Date.now() + 10 * 60 * 1000);
      svc.joinChannelMap.set('https://a1.example', [ch('xchan1'), ch('xchan2')]);
      svc.joinChannelMap.set('https://b1.example', [ch('ychan1')]);
      fetchSpy.mockResolvedValue({ data: { result: { ok: true } } } as any);

      svc.joinChannelQueue();
      await jest.advanceTimersByTimeAsync(3 * 60 * 1000);
      clearInterval(svc.joinChannelIntervalId);

      const urls = fetchSpy.mock.calls.map((c: unknown[]) => String(c[0]));
      expect(urls.some((u: string) => u.startsWith('https://a1.example'))).toBe(false);
      expect(urls.some((u: string) => u.startsWith('https://b1.example'))).toBe(true);
      expect(svc.joinChannelMap.has('https://a1.example')).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('F3: a cycle does not publish a queue for a main whose flood wait started while the cycle ran', async () => {
    const svc = makeService({ clients: [main('a1', '919000000086')] });
    fetchSpy.mockResolvedValue(info(120) as any);
    svc.activeChannelsService.countLowTryChannels.mockImplementation(async () => {
      svc.mainFloodUntil.set('https://a1.example', Date.now() + 10 * 60 * 1000); // the join tick hit FLOOD_WAIT meanwhile
      return 3;
    });

    await svc.joinchannelForClients();

    expect(svc.joinChannelMap.has('https://a1.example')).toBe(false);
    expect(svc.mainSupplyToday.get('919000000086')).toBeUndefined();
  });

  it('F6: one cycle gives each rejoin channel to at most 2 mains', async () => {
    const svc = makeService({ clients: [main('a1', '919000000083'), main('b1', '919000000084'), main('c1', '919000000085')] });
    fetchSpy.mockResolvedValue(info(400) as any);

    await svc.joinchannelForClients();

    // The three mains pick in parallel; the synchronous claim keeps strong-1 to two of them.
    const queues = ['a1', 'b1', 'c1'].map((c) => svc.joinChannelMap.get(`https://${c}.example`).map((x: any) => x.channelId));
    expect(queues.filter((q: string[]) => q.includes('strong-1'))).toHaveLength(2);
    expect(queues.every((q: string[]) => q.length >= 4)).toBe(true);
  });

  it('logs one summary per cycle', async () => {
    const svc = makeService({ clients: [main('a1', '919000000011'), { clientId: 'nm', repl: 'https://nm.example' }] });
    fetchSpy.mockResolvedValue(info(120) as any);

    await svc.joinchannelForClients();

    expect(logs(svc)).toContain('[channel-supply] kind=summary pool=main join=1 channels=5 rejoin=1 skip=no_mobile:1');
  });
});
