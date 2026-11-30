/**
 * L4 named regressions (design 9.4) on the pool key: N1, N2, N6. Each is a pinned bug: green while today's code has the
 * bug, red when a fix lands without flipping the test. Real UsersService verdict, real CMS lease, real connection
 * manager, fake Telegram at the edge (cms-world.ts).
 */
jest.mock('telegram', () => ({
    ...jest.requireActual('telegram'),
    TelegramClient: jest.requireActual('../support/fake-telegram').FakeTelegramClient,
}));

import { connectionManager } from '../../components/Telegram/utils/connection-manager';
import { SessionManager } from '../../components/session-manager/session.service';
import { WarmupPhase } from '../../components/shared/warmup-phases';
import { CmsWorld, resetWorld, startCmsWorld, stopCmsWorld } from '../support/cms-world';
import { FakeTelegramClient, keyIdOf, makeSession } from '../support/fake-telegram';
import { must, pinnedBug } from '../support/pinned-bug';
import { readLease } from '../support/lease-docs';

const MOBILE = '919000000611';
let w: CmsWorld;

beforeAll(async () => { w = await startCmsWorld('reg_pool_key'); }, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => { await resetWorld(w); });
afterEach(async () => { await connectionManager.unregisterClient(MOBILE).catch(() => undefined); });

async function seedPoolAndUser(poolSession: string, userSession: string): Promise<void> {
    await w.bufferModel.collection.insertOne({ mobile: MOBILE, session: poolSession, status: 'active', inUse: false } as any);
    await w.userModel.collection.insertOne({ mobile: MOBILE, session: userSession, expired: false } as any);
}

describe('pool key characterization (keep)', () => {
    test('a free pool key: the default connect takes the CMS lease and holds it while connected', async () => {
        const A = makeSession('pool-free');
        w.server.addAccount(MOBILE, [A]);
        await seedPoolAndUser(A, A);
        await connectionManager.getClient(MOBILE, { autoDisconnect: false, handler: false });
        const doc = await readLease(w.db, MOBILE);
        expect(doc?.holder?.kind).toBe('cms');
        expect(w.server.openSockets(A)).toBe(1);
        w.server.assertNoDuplicate('keep');
    });

    test('a held pool key (live lease): the default connect is refused before any socket', async () => {
        const A = makeSession('pool-held');
        w.server.addAccount(MOBILE, [A]);
        await seedPoolAndUser(A, A);
        await w.db.collection('accountLeases').insertOne({
            _id: MOBILE as any, holder: { kind: 'live', owner: 'live:other:1:x', app: 'tg-aut' },
            until: new Date(Date.now() + 120_000), renewedAt: new Date(), fence: 1,
        });
        await expect(connectionManager.getClient(MOBILE, { autoDisconnect: false, handler: false })).rejects.toThrow(/held/);
        expect(w.server.openSockets(A)).toBe(0);
    });
});

pinnedBug('N1', 'session-manager connect on a held pool key is refused', '1', async () => {
    const A = makeSession('n1-pool');
    w.server.addAccount(MOBILE, [A]);
    await seedPoolAndUser(A, A);
    const live = new FakeTelegramClient(A);
    await live.connect();
    // The peer holds the key the proper way (codex r2 #6): a live lease, so a lease-aware fix must refuse.
    const liveHolder = { kind: 'live', owner: 'live:other:1:n1', app: 'tg-aut' };
    await w.db.collection('accountLeases').insertOne({ _id: MOBILE as any, holder: liveHolder, until: new Date(Date.now() + 120_000), renewedAt: new Date(), fence: 1 });
    const err = await SessionManager.getInstance().validateSession(A, MOBILE).then(() => null, (e: Error) => e);
    must((await readLease(w.db, MOBILE))?.holder?.owner === liveHolder.owner, 'N1-setup', 'the live lease was replaced');
    w.server.assertNoDuplicate('N1');
    // Review 2026-11-30 #6: the fix must refuse on the lease (no error, or a /held/ refusal), not fail some other way.
    must(!err || /held/.test(err.message), 'N1-setup', `validateSession failed for another reason: ${err?.message?.slice(0, 200)}`);
}, /\[N1\] AUTH_KEY_DUPLICATED/);

// Review 2026-11-30 HIGH 1: pinned through the live rotation path (base-client resolveRotationBackupSession raw compare,
// then verifyRotationPersistence :4809), not the dead helper hasDistinctUsersBackupSession. The users row holds another
// serialization (port 80) of the pool key: rotation must not treat it as a backup and connect it next to the pool client.
pinnedBug('N2', 'serialized alias of the pool key is not a backup', '1', async () => {
    const A = makeSession('n2-pool');
    const alias = makeSession('n2-pool', { port: 80 });
    must(alias !== A, 'N2-setup', 'alias is the same string');
    w.server.addAccount(MOBILE, [A]);
    await w.bufferModel.collection.insertOne({
        mobile: MOBILE, session: A, status: 'active', inUse: false, warmupPhase: WarmupPhase.READY, channels: 400, clientId: 'c1', tgId: '7000611',
        // The readiness stamps rotation requires (same as key/rotation.spec.ts).
        ...Object.fromEntries(['privacyUpdatedAt', 'twoFASetAt', 'otherAuthsRemovedAt', 'profilePicsDeletedAt', 'nameBioUpdatedAt', 'usernameUpdatedAt', 'profilePicsUpdatedAt']
            .map((f) => [f, new Date(Date.now() - 86_400_000)])),
    } as any);
    await w.userModel.collection.insertOne({ mobile: MOBILE, session: alias, expired: false, tgId: '7000611' } as any);
    const result = await w.buffer.rotateSession(MOBILE).then((r: unknown) => r, (e: Error) => e);
    must(w.server.log.some((e) => e.type === 'connect' && e.keyId === keyIdOf(A)), 'N2-setup', `rotation never connected the pool key: ${String((result as Error)?.message ?? result).slice(0, 200)}`);
    w.server.assertNoDuplicate('N2');
    const rows = await w.userModel.collection.find({ mobile: MOBILE, expired: { $ne: true } }).toArray();
    must(rows.every((r: any) => keyIdOf(r.session) !== keyIdOf(A)), 'N2', 'rotation kept the alias of the pool key as the users backup');
}, /\[N2\] (AUTH_KEY_DUPLICATED|rotation kept the alias)/);

pinnedBug('N6', 'constructor throw releases at once', '1', async () => {
    // A string GramJS cannot parse: sessionKey falls back to the raw compare, so the verdict matches the pool doc and
    // takes the lease; then `new TelegramManager` throws outside the tenure.
    const bad = 'not-a-session';
    await seedPoolAndUser(bad, bad);
    await expect(connectionManager.getClient(MOBILE, { autoDisconnect: false, handler: false })).rejects.toThrow(/Not a valid string/);
    const doc = await readLease(w.db, MOBILE);
    must(!doc?.holder || doc.until.getTime() <= Date.now(), 'N6', `lease still held by ${doc?.holder?.kind} after the constructor threw`);
}, /\[N6\]/);
