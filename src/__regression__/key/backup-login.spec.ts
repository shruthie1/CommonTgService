/**
 * Backup creation on the pool client (design 9.4 B3, B8, B15; codex b2-r4 #3, b2-r7 #2, codex1 #3). `keep`: fixed on
 * 011a5372.
 *
 * Real: BufferClientService.ensureDistinctUsersBackupSession / rotateSession, createVerifiedSessionClient, the new
 * login (createNewSessionFromContext: code read in 777000 on the pool client, auth.SignIn on a new client), the CMS
 * lease and its end (release vs abandon), UsersService writes, all on the in-memory replica set. Edges: GramJS (fake
 * server: scripted getMe / SignIn errors and failing destroys).
 */
jest.mock('telegram', () => ({
    ...jest.requireActual('telegram'),
    TelegramClient: jest.requireActual('../support/fake-telegram').FakeTelegramClient,
}));

import { connectionManager } from '../../components/Telegram/utils/connection-manager';
import { WarmupPhase } from '../../components/shared/warmup-phases';
import { CmsWorld, resetWorld, startCmsWorld, stopCmsWorld } from '../support/cms-world';
import { keyIdOf, makeSession } from '../support/fake-telegram';
import { readLease } from '../support/lease-docs';

const MOBILE = '919000001311';
let w: CmsWorld;

beforeAll(async () => { w = await startCmsWorld('reg_backup_login'); }, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => { await resetWorld(w); });
afterEach(async () => {
    w.server.releaseHung();
    await connectionManager.unregisterClient(MOBILE).catch(() => undefined);
});

const READY_STAMPS = ['privacyUpdatedAt', 'twoFASetAt', 'otherAuthsRemovedAt', 'profilePicsDeletedAt', 'nameBioUpdatedAt', 'usernameUpdatedAt', 'profilePicsUpdatedAt'];

/** Ready buffer on `pool`; the only users row holds the pool key itself, so a new backup must be logged in. */
async function seed(pool: string): Promise<void> {
    w.server.addAccount(MOBILE, [pool]);
    const stamps = Object.fromEntries(READY_STAMPS.map((f) => [f, new Date(Date.now() - 86_400_000)]));
    await w.bufferModel.collection.insertOne({
        mobile: MOBILE, session: pool, status: 'active', inUse: false, warmupPhase: WarmupPhase.READY, channels: 400,
        clientId: 'c1', tgId: '7001311', ...stamps,
    } as any);
    await w.userModel.collection.insertOne({ mobile: MOBILE, session: pool, expired: false, tgId: '7001311' } as any);
}

const leaseHeld = async () => {
    const d = await readLease(w.db, MOBILE);
    return !!d?.holder && d.until.getTime() > Date.now();
};

describe('B3 teardown failures from session verification reach the lease (keep)', () => {
    test('pool verify fails and its cleanup closes the socket: the lease is released', async () => {
        const pool = makeSession('b3-clean');
        await seed(pool);
        w.server.scriptRpc({ session: pool, method: 'getMe' }, { error: 'RPC_CALL_FAIL', times: 1 });
        await expect(w.buffer.ensureDistinctUsersBackupSession(MOBILE, pool)).resolves.toBe(false);
        expect(w.server.log.some((e) => e.type === 'rpc' && e.keyId === keyIdOf(pool) && e.detail === 'getMe')).toBe(true);
        expect(w.server.openSockets(pool)).toBe(0);
        expect(await leaseHeld()).toBe(false);
    });

    test('pool verify fails and its cleanup destroy fails (socket still open): the lease is left held, not released', async () => {
        const pool = makeSession('b3-unverified');
        await seed(pool);
        w.server.scriptRpc({ session: pool, method: 'getMe' }, { error: 'RPC_CALL_FAIL', times: 1 });
        w.server.scriptDestroy(pool, { throws: 'destroy failed', times: 1 });
        await expect(w.buffer.ensureDistinctUsersBackupSession(MOBILE, pool)).resolves.toBe(false);
        expect(w.server.openSockets(pool)).toBe(1);
        const doc = await readLease(w.db, MOBILE);
        expect(doc?.holder?.kind).toBe('cms');
        expect(await leaseHeld()).toBe(true);
    });
});

describe('B8 a login whose client is not verified closed is never stored (keep)', () => {
    test('rotation: the new login succeeds but its client destroy fails: the new key is not written to users', async () => {
        const pool = makeSession('b8-pool');
        await seed(pool);
        // The new login's own client fails its teardown (both destroy paths), so its key may still be connected.
        const server = w.server as any;
        const signIn = server.signIn.bind(server);
        server.signIn = async (...a: any[]) => {
            const s = await signIn(...a);
            w.server.scriptDestroy(s, { throws: 'destroy failed' });
            w.server.scriptDestroy(s, { throws: 'sender disconnect failed' }, { sender: true });
            return s;
        };
        const result = await w.buffer.rotateSession(MOBILE).then((r: unknown) => r, (e: Error) => e);
        expect(w.server.minted).toHaveLength(1);
        const minted = w.server.minted[0].session;
        expect(result).not.toBe(true);
        const rows = await w.userModel.collection.find({ mobile: MOBILE }).toArray();
        expect(rows.some((r: any) => keyIdOf(r.session) === keyIdOf(minted))).toBe(false);
        // The pool doc is untouched and the pool key is not retired.
        const doc: any = await w.bufferModel.collection.findOne({ mobile: MOBILE });
        expect(doc.status).toBe('active');
        expect(doc.session).toBe(pool);
        w.server.assertNoDuplicate('B8');
    });
});

describe('B15 a new-login error is not a pool-key failure (keep)', () => {
    for (const code of ['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED']) {
        test(`rotation: auth.SignIn fails with ${code}: the pool doc stays active on its key and no users row is expired`, async () => {
            const pool = makeSession(`b15-${code}`);
            await seed(pool);
            w.server.scriptRpc({ mobile: MOBILE, method: 'auth.SignIn' }, { error: code, times: 2 });
            const result = await w.buffer.rotateSession(MOBILE).then((r: unknown) => r, (e: Error) => e);
            expect(result).not.toBe(true);
            expect(w.server.log.some((e) => e.type === 'rpc' && e.detail === 'auth.SignIn')).toBe(true);
            const doc: any = await w.bufferModel.collection.findOne({ mobile: MOBILE });
            expect(doc.status).toBe('active');
            expect(doc.session).toBe(pool);
            expect(w.server.keyState(pool).state).toBe('live');
            expect(await w.userModel.collection.countDocuments({ mobile: MOBILE, expired: true })).toBe(0);
            expect(w.server.openSockets(pool)).toBe(0); // earlier tests leave their own keys open on purpose
        });
    }
});
