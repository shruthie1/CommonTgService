/**
 * Design 9.3 "Rotation, backup create and repair": key/rotation-distinct-key and key/repair-expired-backup (keep).
 * Real BufferClientService rotation and repair, real users writes, real CMS lease, fake Telegram with a real login
 * (auth.SendCode code in 777000 read on the pool client, auth.SignIn mints a NEW key: contracts/fake-telegram.md 13-14).
 * The outcome asserted is what a reader sees: the users row holds a live key that is not the pool key, the pool doc
 * is unchanged, the lease is free, no socket is left open and no key ever had two sockets.
 */
jest.mock('telegram', () => ({
    ...jest.requireActual('telegram'),
    TelegramClient: jest.requireActual('../support/fake-telegram').FakeTelegramClient,
}));

import { connectionManager } from '../../components/Telegram/utils/connection-manager';
import { WarmupPhase } from '../../components/shared/warmup-phases';
import { CmsWorld, resetWorld, startCmsWorld, stopCmsWorld } from '../support/cms-world';
import { FakeTelegramClient, keyIdOf, makeSession } from '../support/fake-telegram';
import { readLease } from '../support/lease-docs';

const MOBILE = '919000000711';
let w: CmsWorld;

beforeAll(async () => { w = await startCmsWorld('reg_rotation'); }, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => { await resetWorld(w); });
afterEach(async () => { await connectionManager.unregisterClient(MOBILE).catch(() => undefined); });

const READY_STAMPS = ['privacyUpdatedAt', 'twoFASetAt', 'otherAuthsRemovedAt', 'profilePicsDeletedAt', 'nameBioUpdatedAt', 'usernameUpdatedAt', 'profilePicsUpdatedAt'];

async function seedReadyBuffer(pool: string): Promise<void> {
    const stamps = Object.fromEntries(READY_STAMPS.map((f) => [f, new Date(Date.now() - 86_400_000)]));
    await w.bufferModel.collection.insertOne({
        mobile: MOBILE, session: pool, status: 'active', inUse: false, warmupPhase: WarmupPhase.READY, channels: 400,
        clientId: 'c1', tgId: '7000000', ...stamps,
    } as any);
}

async function usersRows(): Promise<any[]> {
    return w.userModel.collection.find({ mobile: MOBILE }).toArray();
}

async function expectCleanEnd(pool: string): Promise<void> {
    expect(w.server.openSockets()).toBe(0);
    const lease = await readLease(w.db, MOBILE);
    expect(!lease?.holder || lease.until.getTime() <= Date.now()).toBe(true);
    expect((await w.bufferModel.collection.findOne({ mobile: MOBILE }))?.session).toBe(pool);
    expect(w.server.keyState(pool).state).toBe('live');
    w.server.assertNoDuplicate('keep');
}

describe('key/rotation-distinct-key (keep)', () => {
    test('users row holds the pool key: rotation logs in a NEW key on the pool client and writes only that key', async () => {
        const pool = makeSession('rot-pool');
        w.server.addAccount(MOBILE, [pool]);
        await seedReadyBuffer(pool);
        await w.userModel.collection.insertOne({ mobile: MOBILE, session: pool, expired: false, tgId: '7000000' } as any);

        await expect(w.buffer.rotateSession(MOBILE)).resolves.toBe(true);

        expect(w.server.minted).toHaveLength(1);
        const rows = await usersRows();
        expect(rows).toHaveLength(1);
        expect(rows[0].session).toBe(w.server.minted[0].session);
        expect(keyIdOf(rows[0].session)).not.toBe(keyIdOf(pool));
        expect(w.server.keyState(rows[0].session).state).toBe('live');
        expect((await w.bufferModel.collection.findOne({ mobile: MOBILE }))?.warmupPhase).toBe(WarmupPhase.SESSION_ROTATED);
        await expectCleanEnd(pool);
    });

    test('users row holds a live distinct backup: rotation keeps it and logs in nothing', async () => {
        const pool = makeSession('rot-pool-2');
        const backup = makeSession('rot-backup-2');
        w.server.addAccount(MOBILE, [pool, backup]);
        await seedReadyBuffer(pool);
        await w.userModel.collection.insertOne({ mobile: MOBILE, session: backup, expired: false, tgId: '7000000' } as any);

        await expect(w.buffer.rotateSession(MOBILE)).resolves.toBe(true);

        expect(w.server.minted).toHaveLength(0);
        expect((await usersRows())[0].session).toBe(backup);
        await expectCleanEnd(pool);
    });

    test('users row holds a dead backup: rotation replaces it with a NEW key, never the pool key', async () => {
        const pool = makeSession('rot-pool-3');
        const dead = makeSession('rot-dead-3');
        w.server.addAccount(MOBILE, [pool, dead]);
        w.server.killKey(dead, 'AUTH_KEY_UNREGISTERED');
        await seedReadyBuffer(pool);
        await w.userModel.collection.insertOne({ mobile: MOBILE, session: dead, expired: false, tgId: '7000000' } as any);

        await expect(w.buffer.rotateSession(MOBILE)).resolves.toBe(true);

        const [row] = await usersRows();
        expect(w.server.minted.map((m) => m.session)).toEqual([row.session]);
        expect(keyIdOf(row.session)).not.toBe(keyIdOf(pool));
        await expectCleanEnd(pool);
    });

    test('a held pool key (live lease): rotation skips before any socket or login', async () => {
        const pool = makeSession('rot-held');
        w.server.addAccount(MOBILE, [pool]);
        await seedReadyBuffer(pool);
        await w.userModel.collection.insertOne({ mobile: MOBILE, session: pool, expired: false } as any);
        await w.db.collection('accountLeases').insertOne({
            _id: MOBILE as any, holder: { kind: 'live', owner: 'live:other:1:x', app: 'tg-aut' },
            until: new Date(Date.now() + 120_000), renewedAt: new Date(), fence: 1,
        });

        await expect(w.buffer.rotateSession(MOBILE)).resolves.toBeNull();

        expect(w.server.log.filter((e) => e.type === 'connect')).toHaveLength(0);
        expect(w.server.minted).toHaveLength(0);
        expect((await usersRows())[0].session).toBe(pool);
    });
});

describe('key/repair-expired-backup (keep)', () => {
    async function poolClient(pool: string): Promise<FakeTelegramClient> {
        const c = new FakeTelegramClient(pool);
        await c.connect();
        return c;
    }

    test('every users row expired: repair logs in a NEW key on the live pool client and revives the row with it', async () => {
        const pool = makeSession('rep-pool');
        const old = makeSession('rep-old');
        w.server.addAccount(MOBILE, [pool, old]);
        w.server.killKey(old, 'SESSION_REVOKED');
        await w.userModel.collection.insertOne({ mobile: MOBILE, session: old, expired: true, tgId: '7000000' } as any);
        const client = await poolClient(pool);

        await expect(w.buffer.repairExpiredBackup(MOBILE, pool, client as any)).resolves.toBe('repaired');

        const rows = await usersRows();
        expect(rows).toHaveLength(1);
        expect(rows[0].expired).toBe(false);
        expect(rows[0].session).toBe(w.server.minted[0].session);
        expect(keyIdOf(rows[0].session)).not.toBe(keyIdOf(pool));
        // The login client is closed; only the caller's pool client is open, once.
        expect(w.server.openSockets(rows[0].session)).toBe(0);
        expect(w.server.openSockets(pool)).toBe(1);
        w.server.assertNoDuplicate('keep');
    });

    test('a live row with a re-serialized pool key is not a backup: repair makes a NEW key', async () => {
        const pool = makeSession('rep-alias');
        const alias = makeSession('rep-alias', { port: 80 });
        w.server.addAccount(MOBILE, [pool]);
        await w.userModel.collection.insertOne({ mobile: MOBILE, session: alias, expired: false } as any);
        const client = await poolClient(pool);

        await expect(w.buffer.repairExpiredBackup(MOBILE, pool, client as any)).resolves.toBe('repaired');

        const [row] = await usersRows();
        expect(keyIdOf(row.session)).not.toBe(keyIdOf(pool));
        expect(row.session).toBe(w.server.minted[0].session);
        w.server.assertNoDuplicate('keep');
    });

    test('a live distinct backup: none_needed, no login', async () => {
        const pool = makeSession('rep-none');
        const backup = makeSession('rep-none-b');
        w.server.addAccount(MOBILE, [pool, backup]);
        await w.userModel.collection.insertOne({ mobile: MOBILE, session: backup, expired: false } as any);

        await expect(w.buffer.repairExpiredBackup(MOBILE, pool, await poolClient(pool) as any)).resolves.toBe('none_needed');
        expect(w.server.minted).toHaveLength(0);
    });

    test('a live-marked backup Telegram already removed: expired, replaced with a NEW key, pool doc untouched', async () => {
        // Own mobile: the fake server keeps earlier tests' keys, and every live key of a mobile is in its login list.
        const GONE_MOBILE = '919000000719';
        const pool = makeSession('rep-gone');
        const gone = makeSession('rep-gone-b');
        w.server.addAccount(GONE_MOBILE, [pool, gone]);
        w.server.killKey(gone, 'AUTH_KEY_UNREGISTERED');
        await w.bufferModel.collection.insertOne({ mobile: GONE_MOBILE, session: pool, status: 'active', inUse: false } as any);
        await w.userModel.collection.insertOne({ mobile: GONE_MOBILE, session: gone, expired: false, tgId: '7000001' } as any);
        const client = await poolClient(pool);

        await expect(w.buffer.repairExpiredBackup(GONE_MOBILE, pool, client as any)).resolves.toBe('repaired');

        const rows = await w.userModel.collection.find({ mobile: GONE_MOBILE }).toArray();
        expect(rows).toHaveLength(1);
        expect(rows[0].expired).toBe(false);
        expect(rows[0].session).toBe(w.server.minted[0].session);
        expect(keyIdOf(rows[0].session)).not.toBe(keyIdOf(pool));
        // No connect on the dead backup key.
        expect(w.server.log.filter((e) => e.type === 'connect' && e.keyId === keyIdOf(gone))).toHaveLength(0);
        const doc = await w.bufferModel.collection.findOne({ mobile: GONE_MOBILE });
        expect(doc?.session).toBe(pool);
        expect(doc?.status).toBe('active');
        w.server.assertNoDuplicate('keep');
        await client.destroy();
    });

    test('no users row: nothing is invented', async () => {
        const pool = makeSession('rep-orphan');
        w.server.addAccount(MOBILE, [pool]);
        await expect(w.buffer.repairExpiredBackup(MOBILE, pool, await poolClient(pool) as any)).resolves.toBe('no_users_row');
        expect(await usersRows()).toHaveLength(0);
        expect(w.server.minted).toHaveLength(0);
    });

    test('a spent run budget defers the login', async () => {
        const pool = makeSession('rep-budget');
        w.server.addAccount(MOBILE, [pool]);
        await w.userModel.collection.insertOne({ mobile: MOBILE, session: pool, expired: true } as any);
        await expect(w.buffer.repairExpiredBackup(MOBILE, pool, await poolClient(pool) as any, { budget: { left: 0 } })).resolves.toBe('deferred');
        expect(w.server.minted).toHaveLength(0);
    });
});
