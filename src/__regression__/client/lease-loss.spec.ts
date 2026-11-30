/**
 * CMS lease loss on a default pool-key connect (design 9.4 B1, B14; codex b2-r4). All `keep`: fixed on 011a5372.
 *
 * Real: connectionManager, UsersService.defaultConnectVerdict (takes the lease), acquireCmsPoolLease and its renew
 * loop against the in-memory replica set, TelegramManager + destroyClient. Edges: GramJS (fake server). Clock: only
 * setInterval is faked (the renew tick); Mongo `$$NOW` and the driver's timers stay real.
 * The loss is real: another holder's owner is written into the lease doc, so the renew CAS matches nothing.
 */
jest.mock('telegram', () => ({
    ...jest.requireActual('telegram'),
    TelegramClient: jest.requireActual('../support/fake-telegram').FakeTelegramClient,
}));

import { connectionManager } from '../../components/Telegram/utils/connection-manager';
import { CMS_LEASE_RENEW_MS } from '../../components/shared/cms-pool-lease';
import { CmsWorld, resetWorld, startCmsWorld, stopCmsWorld } from '../support/cms-world';
import { makeSession } from '../support/fake-telegram';
import { readLease } from '../support/lease-docs';

const MOBILE = '919000000911';
let w: CmsWorld;

beforeAll(async () => { w = await startCmsWorld('reg_lease_loss'); }, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => { await resetWorld(w); });
afterEach(async () => {
    jest.useRealTimers();
    w.server.releaseHung();
    await connectionManager.unregisterClient(MOBILE).catch(() => undefined);
});

function fakeRenewTick(): void {
    jest.useFakeTimers({ doNotFake: ['Date', 'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout'] });
}

async function seedPool(A: string): Promise<void> {
    w.server.addAccount(MOBILE, [A]);
    await w.bufferModel.collection.insertOne({ mobile: MOBILE, session: A, status: 'active', inUse: false } as any);
    await w.userModel.collection.insertOne({ mobile: MOBILE, session: A, expired: false } as any);
}

/** Another holder takes the key (its owner in the doc): our next renew matches nothing. */
async function steal(): Promise<void> {
    await w.db.collection('accountLeases').updateOne({ _id: MOBILE as any }, { $set: { 'holder.owner': 'live:other-host:1:stolen', 'holder.kind': 'live' } });
}

async function until(cond: () => boolean | Promise<boolean>, ms = 15_000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (await cond()) return true;
        await new Promise((r) => setTimeout(r, 25));
    }
    return false;
}

test('B14 disconnect on renew loss: a connected default client leaves the key when its renew matches nothing (keep)', async () => {
    const A = makeSession('b14');
    await seedPool(A);
    fakeRenewTick();
    await connectionManager.getClient(MOBILE, { autoDisconnect: false, handler: false });
    expect(w.server.openSockets(A)).toBe(1);
    expect((await readLease(w.db, MOBILE))?.holder?.kind).toBe('cms');
    await steal();
    jest.advanceTimersByTime(CMS_LEASE_RENEW_MS);
    expect(await until(() => w.server.openSockets(A) === 0)).toBe(true);
    expect(connectionManager.hasClient(MOBILE)).toBe(false);
    // The other holder's doc is untouched by our teardown.
    expect((await readLease(w.db, MOBILE))?.holder?.owner).toBe('live:other-host:1:stolen');
    w.server.assertNoDuplicate('B14');
}, 60_000);

test('B1 disconnect connecting client on lease loss: a build hung in connect ends with no socket and no client (keep)', async () => {
    const A = makeSession('b1');
    await seedPool(A);
    w.server.scriptConnect(A, { hang: true, times: 1 });
    fakeRenewTick();
    const pending = connectionManager.getClient(MOBILE, { autoDisconnect: false, handler: false }).then(() => null, (e: Error) => e);
    expect(await until(() => w.server.hungCount() === 1)).toBe(true);
    await steal();
    jest.advanceTimersByTime(CMS_LEASE_RENEW_MS);
    // Let the renew CAS land and the lost handler run, then let the hung GramJS connect resolve (rule 7: it opens its
    // socket even after destroy).
    await until(async () => false, 500);
    w.server.releaseHung();
    const err = await pending;
    expect(err).toBeInstanceOf(Error);
    expect(await until(() => w.server.openSockets(A) === 0)).toBe(true);
    expect(connectionManager.hasClient(MOBILE)).toBe(false);
    expect((await readLease(w.db, MOBILE))?.holder?.owner).toBe('live:other-host:1:stolen');
}, 60_000);
