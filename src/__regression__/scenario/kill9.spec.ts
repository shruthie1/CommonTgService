/**
 * A0.4 (design 9.4): kill -9 during a CMS pool hold. The dead process never releases; no other CMS process and no
 * pool-key connect takes the key before the TTL ends. `keep` for pool holds (011a5372). The `key:` (backup key) half
 * has no lease today: pinned as D1.3 in key/backup-key.spec.ts.
 *
 * Real: acquireCmsPoolLease (the $$NOW CAS) on the in-memory replica set, two CMS owners (distinct holder owners, as
 * two processes have), connectionManager + UsersService.defaultConnectVerdict. Edge: GramJS (fake server).
 * "kill -9" = the holder's renew stops and nothing is released (`abandon()` stops the timer and writes nothing).
 */
jest.mock('telegram', () => ({
    ...jest.requireActual('telegram'),
    TelegramClient: jest.requireActual('../support/fake-telegram').FakeTelegramClient,
}));

import { acquireCmsPoolLease } from '../../components/shared/cms-pool-lease';
import { connectionManager } from '../../components/Telegram/utils/connection-manager';
import { CmsWorld, resetWorld, startCmsWorld, stopCmsWorld } from '../support/cms-world';
import { makeSession } from '../support/fake-telegram';
import { readLease } from '../support/lease-docs';

const MOBILE = '919000001311';
const TTL_MS = 3_000;
let w: CmsWorld;

beforeAll(async () => { w = await startCmsWorld('reg_kill9'); }, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => { await resetWorld(w); });
afterEach(async () => { await connectionManager.unregisterClient(MOBILE).catch(() => undefined); });

const owner = (n: number) => ({ kind: 'cms' as const, owner: `cms:host${n}:${1000 + n}:a0-4`, app: 'cms' as const });

test('A0.4 kill -9 during a pool hold: no take before TTL, then the key is free (keep)', async () => {
    const A = makeSession('a04-pool');
    w.server.addAccount(MOBILE, [A]);
    await w.bufferModel.collection.insertOne({ mobile: MOBILE, session: A, status: 'active', inUse: false } as any);
    await w.userModel.collection.insertOne({ mobile: MOBILE, session: A, expired: false } as any);

    const dead = await acquireCmsPoolLease(w.db as any, MOBILE, { ttlMs: TTL_MS, renewMs: 60_000, holder: owner(1) });
    expect(dead.ok).toBe(true);
    dead.lease!.abandon(); // the process dies: no renew, no release

    const second = await acquireCmsPoolLease(w.db as any, MOBILE, { ttlMs: TTL_MS, renewMs: 60_000, holder: owner(2) });
    expect(second.ok).toBe(false);
    // This process's default connect on the pool key is refused too, before any socket.
    await expect(connectionManager.getClient(MOBILE, { autoDisconnect: false, handler: false })).rejects.toThrow(/held/);
    expect(w.server.openSockets(A)).toBe(0);
    expect((await readLease(w.db, MOBILE))?.holder?.owner).toBe(owner(1).owner);

    await new Promise((r) => setTimeout(r, TTL_MS + 300));
    const after = await acquireCmsPoolLease(w.db as any, MOBILE, { ttlMs: TTL_MS, renewMs: 60_000, holder: owner(2) });
    expect(after.ok).toBe(true);
    await after.lease!.release();
}, 30_000);
