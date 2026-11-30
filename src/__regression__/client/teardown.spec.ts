/**
 * TelegramManager teardown truth (design 9.4 B4, B5, B6, B7 `keep`, fixed on 011a5372; D1.2 pinned).
 *
 * Real: TelegramManager, client-operations createClient / destroyClient. Edge: GramJS (fake server; its socket table
 * is the truth, never `_destroyed`). No Mongo needed.
 */
jest.mock('telegram', () => ({
    ...jest.requireActual('telegram'),
    TelegramClient: jest.requireActual('../support/fake-telegram').FakeTelegramClient,
}));
jest.mock('telegram/Helpers', () => ({ ...jest.requireActual('telegram/Helpers'), sleep: jest.fn(() => Promise.resolve()) }));

import TelegramManager from '../../components/Telegram/TelegramManager';
import { FakeTelegramServer, makeSession, useFakeTelegram } from '../support/fake-telegram';
import { must, pinnedBug } from '../support/pinned-bug';
import { installMemoryRedis } from '../support/memory-redis';

beforeAll(() => { installMemoryRedis(); });

const MOBILE = '919000001011';
let server: FakeTelegramServer;

beforeEach(() => { server = new FakeTelegramServer(); useFakeTelegram(server); });
afterEach(() => { server.releaseHung(); useFakeTelegram(null); });

async function until(cond: () => boolean, ms = 5_000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (cond()) return true;
        await new Promise((r) => setTimeout(r, 10));
    }
    return false;
}

test('B5 retain failed clients / B7 failed teardown across repeated destroys: the verdict follows the socket (keep)', async () => {
    const A = makeSession('b5');
    server.addAccount(MOBILE, [A]);
    const tm: any = new TelegramManager(A, MOBILE);
    await tm.createClient(false);
    expect(server.openSockets(A)).toBe(1);
    server.scriptDestroy(A, { throws: 'destroy failed', times: 1 });
    server.scriptDestroy(A, { throws: 'sender failed', times: 1 }, { sender: true });
    await tm.destroy();
    expect(tm.lastDestroyOk).toBe(false);
    expect(server.openSockets(A)).toBe(1);
    // The second destroy retries the same client (not "nothing to close") and reports the real verdict.
    await tm.destroy();
    expect(tm.lastDestroyOk).toBe(true);
    expect(server.openSockets(A)).toBe(0);
});

test('B5/B7 destroy resolves but the socket stays open: a later destroy still closes it (keep)', async () => {
    const A = makeSession('b7');
    server.addAccount(MOBILE, [A]);
    const tm: any = new TelegramManager(A, MOBILE);
    await tm.createClient(false);
    server.scriptDestroy(A, { throws: 'destroy failed' });
    server.scriptDestroy(A, { throws: 'sender failed', times: 2 }, { sender: true });
    await tm.destroy();
    await tm.destroy();
    expect(tm.lastDestroyOk).toBe(false);
    expect(server.openSockets(A)).toBe(1);
    await tm.destroy();
    expect(tm.lastDestroyOk).toBe(true);
    expect(server.openSockets(A)).toBe(0);
});

test('B6 no construction after loss: destroy while config loads means no client and no socket (keep)', async () => {
    const A = makeSession('b6');
    server.addAccount(MOBILE, [A]);
    const tm: any = new TelegramManager(A, MOBILE);
    const building = tm.createClient(false);
    await tm.destroy(); // the caller gave up (lease lost) before the raw client exists
    await expect(building).rejects.toThrow(/aborted before connect/);
    expect(server.log.filter((e) => e.type === 'connect')).toHaveLength(0);
    expect(server.openSockets(A)).toBe(0);
});

test('B4 actual in-flight client: destroy during a hung connect reaches the raw client, not "nothing to close" (keep)', async () => {
    const A = makeSession('b4');
    server.addAccount(MOBILE, [A]);
    server.scriptConnect(A, { hang: true, times: 1 });
    const tm: any = new TelegramManager(A, MOBILE);
    const building = tm.createClient(false).then(() => null, (e: Error) => e);
    expect(await until(() => server.hungCount() === 1)).toBe(true);
    const raw = tm.pendingClient;
    expect(raw).toBeTruthy();
    await tm.destroy();
    expect(raw._destroyed).toBe(true);
    server.releaseHung();
    await building;
    await tm.destroy().catch(() => undefined);
});

// D1.2 (design 9.4, stage 1 and 3): GramJS ignores destroy() during connect; the late connect opens its socket after
// the teardown said done. Pinned on the TelegramManager alone (connectionManager catches it when a lease loss marks
// the build: lease-loss.spec B1).
pinnedBug('D1.2', 'late connect is closed before release', '1, 3', async () => {
    const A = makeSession('d12');
    server.addAccount(MOBILE, [A]);
    server.scriptConnect(A, { hang: true, times: 1 });
    const tm: any = new TelegramManager(A, MOBILE);
    const building = tm.createClient(false).then(() => null, (e: Error) => e);
    must(await until(() => server.hungCount() === 1), 'D1.2-setup', 'connect never hung');
    await tm.destroy();
    const verdict = tm.lastDestroyOk;
    must(typeof verdict === 'boolean', 'D1.2-setup', `destroy left no verdict (lastDestroyOk=${String(verdict)})`);
    server.releaseHung();
    await building;
    // Review 2026-11-30 MED 3: the outcome is the socket. A destroy that only answers "false" is not a fix: after the
    // abandoned connect settles, no socket may be left open, with no extra cleanup call before this check.
    await until(() => server.openSockets(A) === 0, 500);
    must(server.openSockets(A) === 0, 'D1.2', `late connect left ${server.openSockets(A)} socket(s) open after destroy (verdict=${verdict})`);
}, /\[D1\.2\] late connect left 1 socket\(s\) open after destroy \(verdict=true\)/);
