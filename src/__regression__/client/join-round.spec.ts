/**
 * Design 9.4 N9 family: a CMS join round on a pool key versus the CMS lease cap (CMS_LEASE_MAX_LIFETIME_MS, 13 min
 * since 2026-12-01, derived from the join config; it was 5 min).
 *
 * Real: BufferClientService.processJoinChannelSequentially (the round loop), TelegramService.tryJoiningChannel,
 * connectionManager + UsersService.defaultConnectVerdict (takes the lease), acquireCmsPoolLease with its renew loop and
 * cap, all on the in-memory replica set. Edges: GramJS (fake server) and the clock. The clock is virtual: the join
 * gaps (telegram/Helpers sleep) advance Date.now and the faked setInterval (the renew tick) by the gap, so the cap
 * check sees round time; Mongo `$$NOW` stays real, so the lease TTL never expires inside a test.
 */
jest.mock('telegram', () => ({
    ...jest.requireActual('telegram'),
    TelegramClient: jest.requireActual('../support/fake-telegram').FakeTelegramClient,
}));
let virtualMs = 0;
jest.mock('telegram/Helpers', () => ({
    ...jest.requireActual('telegram/Helpers'),
    // Awaitable hook: a test step injected at a gap finishes (writes committed) before the round resumes.
    sleep: jest.fn(async (ms: number) => { await (global as any).__advanceVirtual?.(ms); await new Promise((r) => (global as any).__realSetTimeout(r, 30)); }),
}));
jest.mock('../../utils/bot-notice', () => ({ sendBotNotice: jest.fn(() => Promise.resolve({ sent: true })) }));

import { TelegramService } from '../../components/Telegram/Telegram.service';
import { connectionManager } from '../../components/Telegram/utils/connection-manager';
import { CMS_LEASE_MAX_LIFETIME_MS } from '../../components/shared/cms-pool-lease';
import { CmsWorld, resetWorld, startCmsWorld, stopCmsWorld } from '../support/cms-world';
import { keyIdOf, makeSession } from '../support/fake-telegram';
import { readLease } from '../support/lease-docs';
import { must, pinnedBug } from '../support/pinned-bug';

const MOBILE = '919000000921';
const realNow = Date.now.bind(Date);
const realSetTimeout = global.setTimeout;
(global as any).__realSetTimeout = realSetTimeout;
let w: CmsWorld;

beforeAll(async () => {
    w = await startCmsWorld('reg_join_round');
    (w.buffer as any).telegramService = new TelegramService(w.users, null as any, null as any, w.buffer, null as any);
    (w.buffer as any).activeChannelsService = { findOne: async () => null };
}, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => {
    await resetWorld(w);
    virtualMs = 0;
    (w.buffer as any).joinChannelMap.clear();
    (w.buffer as any).dailyJoinCounts?.clear?.();
});
afterEach(async () => {
    (global as any).__advanceVirtual = undefined;
    jest.restoreAllMocks();
    jest.useRealTimers();
    w.server.releaseHung();
    await connectionManager.unregisterClient(MOBILE).catch(() => undefined);
});

/** Virtual clock: Date.now = real + virtualMs; setInterval faked and advanced with it (the lease renew tick). */
function virtualClock(): void {
    jest.useFakeTimers({ doNotFake: ['Date', 'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout'] });
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + virtualMs);
    (global as any).__advanceVirtual = (ms: number) => { virtualMs += ms; jest.advanceTimersByTime(ms); };
}

/** Only the inter-join gap draw (gaussianRandom(120000, 30000, 90000, 180000)) is forced; other draws stay real. */
function forceJoinGap(ms: number): void {
    const helper = require('../../components/shared/client-helper.utils').ClientHelperUtils;
    const real = helper.gaussianRandom.bind(helper);
    jest.spyOn(helper, 'gaussianRandom').mockImplementation((...a: any[]) =>
        (a[0] === 120000 && a[1] === 30000 && a[2] === 90000 && a[3] === 180000 ? ms : real(...a)));
}

function channels(n: number): any[] {
    return Array.from({ length: n }, (_, i) => ({ channelId: `-100${i + 1}`, username: `regch${i + 1}`, canSendMsgs: true }));
}

async function seedPool(): Promise<string> {
    const A = makeSession('join-round-pool');
    w.server.addAccount(MOBILE, [A]);
    await w.bufferModel.collection.insertOne({ mobile: MOBILE, session: A, status: 'active', inUse: false, channels: 10, clientId: 'c1' } as any);
    await w.userModel.collection.insertOne({ mobile: MOBILE, session: A, expired: false } as any);
    return A;
}

function joinRpcs(): number {
    return w.server.log.filter((e) => e.type === 'rpc' && (e.detail === 'channels.JoinChannel' || e.detail === 'JoinChannel')).length;
}

async function runRound(): Promise<void> {
    (w.buffer as any).joinChannelMap.set(MOBILE, channels(4));
    virtualClock();
    await (w.buffer as any).processJoinChannelSequentially();
}

test('join round (keep): 4 queued joins all reach Telegram, the queue empties, no key gets two sockets', async () => {
    await seedPool();
    await runRound();
    expect(virtualMs).toBeGreaterThanOrEqual(3 * 90_000);
    expect(joinRpcs()).toBe(4);
    expect((w.buffer as any).joinChannelMap.has(MOBILE)).toBe(false);
    expect(w.server.openSockets()).toBe(0);
    w.server.assertNoDuplicate('keep');
}, 60_000);

// N9 (fixed 2026-12-01): the 5 min cap cut a join round mid-way (destroy, then a fresh connect and lease for the next
// join; 79 such cuts in live logs). The cap is now derived from the join config (max joins x max gap + 60 s = 13 min),
// so the longest round (4 joins, 180 s gaps) runs on one connect and one lease. Holding the key across the gaps is the
// owner's design (disconnecting between joins was ruled out).
test('N9 join round at the max gap (4 joins, 180 s apart) runs past the old 5 min cap on one connect, never cut (keep)', async () => {
    const A = await seedPool();
    forceJoinGap(180_000);
    const warn = jest.spyOn(require('../../utils/logger').Logger.prototype, 'warn');
    await runRound();
    const connects = w.server.log.filter((e) => e.type === 'connect' && e.keyId === keyIdOf(A)).length;
    const cuts = warn.mock.calls.filter((c) => /cms-lease kind=lost/.test(String(c[0]))).length;
    expect(virtualMs).toBeGreaterThanOrEqual(3 * 180_000);
    expect(virtualMs).toBeGreaterThan(5 * 60_000);
    expect(joinRpcs()).toBe(4);
    expect(cuts).toBe(0);
    expect(connects).toBe(1);
    expect(virtualMs).toBeLessThan(CMS_LEASE_MAX_LIFETIME_MS);
    expect(w.server.openSockets(A)).toBe(0);
    const lease = await readLease(w.db, MOBILE);
    expect(!lease?.holder || lease.until.getTime() <= realNow()).toBe(true);
    w.server.assertNoDuplicate('N9');
}, 60_000);

/** Another holder (tg-aut) takes the key between two joins: our renew CAS then matches nothing. */
async function liveTakesKey(): Promise<void> {
    await w.db.collection('accountLeases').updateOne({ _id: MOBILE as any }, {
        $set: { holder: { kind: 'live', owner: 'live:other-host:1:taken', app: 'tg-aut' }, until: new Date(realNow() + 10 * 60_000), renewedAt: new Date(realNow()) },
    });
}

test('N9c lease refused after two joins keeps the rest queued, no quarantine (keep)', async () => {
    const A = await seedPool();
    forceJoinGap(100_000);
    (w.buffer as any).joinChannelMap.set(MOBILE, channels(4));
    virtualClock();
    const adv = (global as any).__advanceVirtual;
    let taken = false;
    (global as any).__advanceVirtual = async (ms: number) => {
        if (!taken && ms === 100_000 && joinRpcs() === 2) { taken = true; await liveTakesKey(); }
        adv(ms);
    };
    await (w.buffer as any).processJoinChannelSequentially();
    const doc: any = await w.bufferModel.collection.findOne({ mobile: MOBILE });
    const left = ((w.buffer as any).joinChannelMap.get(MOBILE) ?? []).length;
    const lease = await readLease(w.db, MOBILE);
    expect(taken).toBe(true);
    expect(joinRpcs()).toBe(2);
    expect(left).toBe(2);
    expect(doc).toMatchObject({ status: 'active' });
    expect(lease?.holder?.owner).toBe('live:other-host:1:taken');
    expect(w.server.openSockets(A)).toBe(0);
    w.server.assertNoDuplicate('keep');
}, 60_000);

// N9b: no step deadline today. A join RPC that never settles holds the round, the lease and the socket.
// Not fixed by the 2026-12-01 cap change: only a step deadline fixes it. Since then the cap closes a hung round's
// socket after 13 min (was 5); the round itself still never settles.
// TIMER CONTRACT for the stage-1 fix (review 2026-11-30 MED 5, codex r1 #5): setTimeout stays real here (the Mongo
// driver needs it), so the step deadline MUST run on setInterval or on Date.now polling (both virtual in this test).
// A deadline on a real setTimeout would leave this pin green after the fix; the spy below catches that: any
// setTimeout of 30 s or more scheduled from the round's own code (src/components/shared, buffer-clients, promote-clients; the connect
// and validate timeouts in Telegram/ are existing and excluded) during the round fails the pin as an
// unexpected error ([N9b-contract]), so the fixing commit must meet the contract or re-time this test.
const SPEC_MARK = 'join-round.spec';
/** First stack frame outside node_modules and node internals; SPEC_MARK when it is this spec file. */
function appCaller(stack?: string): string {
    // slice(2): line 0 is "Error", line 1 is the mock implementation in this file.
    const frames = (stack ?? '').split('\n').slice(2).filter((f) => !/node_modules|node:internal|\(<anonymous>\)/.test(f));
    const first = frames[0] ?? '';
    return first.includes('join-round.spec.ts') ? SPEC_MARK : first;
}

pinnedBug('N9b', 'slow RPC or organic pause hits the step deadline and tears down', '1', async () => {
    const A = await seedPool();
    w.server.scriptRpc({ session: A, method: 'channels.JoinChannel' }, { hang: true, times: 1 });
    (w.buffer as any).joinChannelMap.set(MOBILE, channels(2));
    virtualClock();
    const longRealTimers: string[] = [];
    let controlSeen = false;
    const realST = global.setTimeout;
    const spy = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...rest: any[]) => {
        if ((ms ?? 0) >= 30_000) {
            // The immediate app caller: the first frame outside node_modules (jest-mock) and node internals (codex r4 #1).
            const caller = appCaller(new Error().stack);
            if (caller === SPEC_MARK) controlSeen = true;
            else if (/src[\\/]components[\\/](shared|buffer-clients|promote-clients)[\\/]/.test(caller)) longRealTimers.push(`${ms} ms at ${caller.trim()}`);
        }
        return realST(fn, ms, ...rest);
    }) as any);
    // Positive control: a 30 s setTimeout from this file resolves to this file (the caller finder sees past jest-mock).
    clearTimeout(setTimeout(() => undefined, 30_000));
    must(controlSeen, 'N9b-contract', 'the setTimeout caller finder did not see the control call from this spec');
    let settled = false;
    const round = (w.buffer as any).processJoinChannelSequentially().finally(() => { settled = true; });
    for (let i = 0; i < 100 && w.server.hungCount() === 0; i++) await new Promise((r) => realSetTimeout(r, 20));
    must(w.server.hungCount() === 1, 'N9b-setup', 'the join RPC never started');
    (global as any).__advanceVirtual(10 * 60_000);
    await new Promise((r) => realSetTimeout(r, 500));
    const open = w.server.openSockets(A);
    spy.mockRestore();
    try {
        must(longRealTimers.length === 0, 'N9b-contract', `step deadline on a real setTimeout breaks the timer contract: ${longRealTimers.join('; ')}`);
        must(settled, 'N9b', 'a hung join RPC still holds the round 10 virtual minutes later');
        must(open === 0, 'N9b', 'a hung join RPC still holds the pool key socket');
    } finally {
        w.server.releaseHung();
        await round.catch(() => undefined);
    }
}, /^\[N9b\] a hung join RPC still holds the round/, 60_000);

// N9d: the round re-reads nothing between steps. The mobile becomes a main mid-round (cutover) and the round keeps
// joining on it.
pinnedBug('N9d', 'cutover between steps ends the round', '1', async () => {
    await seedPool();
    forceJoinGap(100_000);
    (w.buffer as any).joinChannelMap.set(MOBILE, channels(3));
    virtualClock();
    const adv = (global as any).__advanceVirtual;
    let cut = false;
    (global as any).__advanceVirtual = async (ms: number) => {
        if (!cut && ms === 100_000 && joinRpcs() === 1) {
            await w.bufferModel.collection.updateOne({ mobile: MOBILE }, { $set: { inUse: true, message: 'cutover: now main' } });
            await w.db.collection('clients').insertOne({ clientId: 'c1', mobile: MOBILE } as any);
            cut = (await w.bufferModel.collection.findOne({ mobile: MOBILE }))?.inUse === true;
        }
        adv(ms);
    };
    await (w.buffer as any).processJoinChannelSequentially();
    must(cut, 'N9d-setup', 'the cutover was never written');
    must(joinRpcs() === 1, 'N9d', `${joinRpcs() - 1} join(s) ran on the mobile after it became a main`);
}, /^\[N9d\] \d+ join\(s\) ran on the mobile after it became a main/, 60_000);
