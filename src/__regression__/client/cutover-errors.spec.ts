/**
 * Cutover error paths on the candidate's pool key (design 9.4 B11, B12, B13; cms-codex2 #3 #4, codex1 #1). `keep`:
 * fixed on 011a5372, outcomes measured here.
 *
 * Real: ClientService.updateClientSession (cutover), acquireCmsPoolLease and its renew loop, connectionManager,
 * TelegramManager, ensureCutoverBackup -> repairExpiredBackup -> the real new login (foreign 2FA -> dropForeign2fa),
 * UsersService.expireAccount and the retire guard, on the in-memory replica set. Edges: GramJS (fake server), the
 * bot-notice transport, `sleep`, and the setup registry. Clock: only setInterval is faked in B12 (the renew tick).
 */
jest.mock('telegram', () => ({
    ...jest.requireActual('telegram'),
    TelegramClient: jest.requireActual('../support/fake-telegram').FakeTelegramClient,
}));
jest.mock('telegram/Helpers', () => ({ ...jest.requireActual('telegram/Helpers'), sleep: jest.fn(() => Promise.resolve()) }));
jest.mock('../../utils/bot-notice', () => ({ sendBotNotice: jest.fn(() => Promise.resolve({ sent: true })) }));

import { ClientService } from '../../components/clients/client.service';
import { createClientModel } from '../../components/__tests__/api-test-helpers';
import { connectionManager } from '../../components/Telegram/utils/connection-manager';
import { CMS_LEASE_RENEW_MS } from '../../components/shared/cms-pool-lease';
import { CmsWorld, resetWorld, startCmsWorld, stopCmsWorld } from '../support/cms-world';
import { makeSession } from '../support/fake-telegram';
import { readLease } from '../support/lease-docs';

const OLD = '919000001411';
const NEW = '919000001412';
const CLIENT = 'regclient14';
let w: CmsWorld;
let clientModel: ReturnType<typeof createClientModel>;
let svc: any;

beforeAll(async () => {
    w = await startCmsWorld('reg_cutover_errors');
    clientModel = createClientModel(w.ctx.connection);
}, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => {
    await resetWorld(w);
    connectionManager.takeTeardownFailure(NEW);
});
afterEach(async () => {
    jest.useRealTimers();
    w.server.releaseHung();
    await connectionManager.unregisterClient(NEW).catch(() => undefined);
});

/** Old main on OLD, candidate NEW on pool key `candidate`, users rows of NEW as given. */
async function seed(candidate: string, users: Array<{ session: string; expired: boolean }>): Promise<void> {
    w.server.addAccount(NEW, [candidate, ...users.map((u) => u.session)]);
    await clientModel.collection.insertOne({ clientId: CLIENT, mobile: OLD, session: makeSession('cutover-err-old'), name: 'Reg', username: 'reg', dbcoll: 'reg' } as any);
    await w.bufferModel.collection.insertOne({ mobile: NEW, session: candidate, status: 'active', inUse: false, clientId: CLIENT, tgId: '7001412' } as any);
    for (const u of users) await w.userModel.collection.insertOne({ mobile: NEW, session: u.session, expired: u.expired, tgId: '7001412' } as any);
    const setup = { clientId: CLIENT, existingMobile: OLD, newMobile: NEW, archiveOld: false, formalities: false, days: 0, reason: 'regression', candidateSession: candidate };
    svc = new ClientService(clientModel as any, {
        getActiveClientSetup: () => setup,
        clearActiveClientSetup: () => undefined,
    } as any, w.buffer, w.users);
    svc.isInitialized = true;
}

const cutover = () => svc.updateClientSession('new-main-session', NEW, CLIENT).then(() => null, (e: Error) => e);
const mainMobile = async () => ((await clientModel.collection.findOne({ clientId: CLIENT })) as any)?.mobile;

async function until(cond: () => boolean | Promise<boolean>, ms = 15_000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (await cond()) return true;
        await new Promise((r) => setTimeout(r, 25));
    }
    return false;
}

/** The dead candidate key is the evidence (codex r4 #5): its pool row is retired and its users row expired. */
async function expectCandidateRetired(A: string): Promise<void> {
    const pool: any = await w.bufferModel.collection.findOne({ mobile: NEW });
    expect(pool?.status).toBe('inactive');
    expect(pool?.inUse).toBe(false);
    const cand: any = await w.userModel.collection.findOne({ mobile: NEW, session: A });
    expect(cand?.expired).toBe(true);
}

describe('B13 the candidate session is the evidence in cutover error handlers (keep)', () => {
    test('candidate getMe fails with AUTH_KEY_UNREGISTERED: the live users backup is not expired, the cutover does not commit', async () => {
        const A = makeSession('b13-cand');
        const B = makeSession('b13-backup');
        await seed(A, [{ session: B, expired: false }, { session: A, expired: false }]);
        w.server.scriptRpc({ session: A, method: 'getMe' }, { error: 'AUTH_KEY_UNREGISTERED' });
        const err = await cutover();
        expect(err).toBeInstanceOf(Error);
        expect(String(err?.message)).toMatch(/AUTH_KEY_UNREGISTERED/);
        await expectCandidateRetired(A);
        expect(w.server.log.some((e) => e.type === 'rpc' && e.detail === 'getMe')).toBe(true);
        expect(await mainMobile()).toBe(OLD);
        const backup: any = await w.userModel.collection.findOne({ mobile: NEW, session: B });
        expect(backup?.expired).toBe(false);
    });

    test('candidate connect fails with AUTH_KEY_UNREGISTERED: the live users backup is not expired', async () => {
        const A = makeSession('b13-cand-connect');
        const B = makeSession('b13-backup-connect');
        await seed(A, [{ session: B, expired: false }, { session: A, expired: false }]);
        w.server.scriptConnect(A, { error: 'AUTH_KEY_UNREGISTERED' });
        const err = await cutover();
        expect(err).toBeInstanceOf(Error);
        expect(String(err?.message)).toMatch(/AUTH_KEY_UNREGISTERED/);
        await expectCandidateRetired(A);
        expect(await mainMobile()).toBe(OLD);
        const backup: any = await w.userModel.collection.findOne({ mobile: NEW, session: B });
        expect(backup?.expired).toBe(false);
    });
});

describe('B11 a foreign 2FA found by the cutover backup login never becomes the main (keep)', () => {
    test('no live backup, the account has a foreign 2FA password: the cutover stops, the main stays the old mobile', async () => {
        const A = makeSession('b11-cand');
        await seed(A, [{ session: makeSession('b11-expired'), expired: true }]);
        w.server.setPassword(NEW, 'not-our-password');
        const err = await cutover();
        expect(err).toBeInstanceOf(Error);
        expect(w.server.log.some((e) => e.type === 'rpc' && e.detail === 'auth.SignIn')).toBe(true);
        expect(await mainMobile()).toBe(OLD);
        expect(w.server.openSockets(A)).toBe(0);
        w.server.assertNoDuplicate('B11');
    });
});

describe('B12 lease loss while the candidate connect is pending (keep)', () => {
    test('the renew is lost during a hung candidate connect: no commit, the socket ends closed, the other holder keeps the key', async () => {
        const A = makeSession('b12-cand');
        await seed(A, [{ session: makeSession('b12-backup'), expired: false }]);
        w.server.scriptConnect(A, { hang: true, times: 1 });
        const warn = jest.spyOn(svc.logger, 'warn');
        jest.useFakeTimers({ doNotFake: ['Date', 'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout'] });
        const pending = cutover();
        expect(await until(() => w.server.hungCount() === 1)).toBe(true);
        expect((await readLease(w.db, NEW))?.holder?.kind).toBe('cms');
        await w.db.collection('accountLeases').updateOne({ _id: NEW as any }, { $set: { 'holder.owner': 'live:other-host:1:b12', 'holder.kind': 'live' } });
        const lostLogged = () => warn.mock.calls.some((c) => /cms-lease kind=lost/.test(String(c[0])));
        jest.advanceTimersByTime(CMS_LEASE_RENEW_MS);
        // Barrier (codex r4 #8): the renew matched nothing and the lease reported lost before the connect is released.
        expect(await until(lostLogged)).toBe(true);
        w.server.releaseHung();
        const err = await pending;
        expect(err).toBeInstanceOf(Error);
        expect(await mainMobile()).toBe(OLD);
        expect(await until(() => w.server.openSockets(A) === 0)).toBe(true);
        expect((await readLease(w.db, NEW))?.holder?.owner).toBe('live:other-host:1:b12');
        warn.mockRestore();
    }, 60_000);
});
