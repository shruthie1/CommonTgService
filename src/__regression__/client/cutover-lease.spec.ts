/**
 * Cutover connect on the candidate's pool key under a CMS lease (design 9.3 swap row, 9.4 N4).
 *
 * Real: ClientService.updateClientSession, acquireCmsPoolLease on accountLeases, connectionManager (teardown verdict),
 * TelegramManager + destroyClient, UsersService / BufferClientService on the in-memory replica set. Edges only: GramJS
 * (fake server: scripted getMe error and failing destroy), the bot-notice transport, `sleep`, and the setup registry
 * that setupClient fills (`telegramService.getActiveClientSetup`).
 *
 * Old mock kept: cutover-revalidation.spec.ts mocks connectionManager; not closure evidence for the lease (9.2).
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
import { CmsWorld, resetWorld, startCmsWorld, stopCmsWorld } from '../support/cms-world';
import { makeSession } from '../support/fake-telegram';
import { readLease } from '../support/lease-docs';
import { must, pinnedBug } from '../support/pinned-bug';

const OLD = '919000000811';
const NEW = '919000000812';
const CLIENT = 'regclient2';
let w: CmsWorld;
let clientModel: ReturnType<typeof createClientModel>;
let svc: any;

beforeAll(async () => {
    w = await startCmsWorld('reg_cutover_lease');
    clientModel = createClientModel(w.ctx.connection);
}, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => {
    await resetWorld(w);
    connectionManager.takeTeardownFailure(NEW);
});
afterEach(async () => { await connectionManager.unregisterClient(NEW).catch(() => undefined); });

async function seed(candidate: string): Promise<void> {
    w.server.addAccount(NEW, [candidate]);
    await clientModel.collection.insertOne({ clientId: CLIENT, mobile: OLD, session: makeSession('cutover-old'), name: 'Reg', username: 'reg', dbcoll: 'reg' } as any);
    await w.bufferModel.collection.insertOne({ mobile: NEW, session: candidate, status: 'active', inUse: false, clientId: CLIENT, tgId: '777002' } as any);
    const setup = { clientId: CLIENT, existingMobile: OLD, newMobile: NEW, archiveOld: false, formalities: false, days: 0, reason: 'regression', candidateSession: candidate };
    svc = new ClientService(clientModel as any, {
        getActiveClientSetup: () => setup,
        clearActiveClientSetup: () => undefined,
    } as any, w.buffer, w.users);
    svc.isInitialized = true; // onModuleInit's cache refresh is not under test
}

/** Runs the cutover, which must fail in the candidate connect (getMe), after a socket was opened. */
async function cutoverFailsAtGetMe(A: string): Promise<void> {
    const err = await svc.updateClientSession('new-main-session', NEW, CLIENT).then(() => null, (e: Error) => e);
    must(err, 'setup', 'cutover did not fail');
    const reached = w.server.log.some((e) => e.type === 'rpc' && e.detail === 'getMe');
    must(reached, 'setup', `cutover failed before the candidate connect: ${String(err.message).slice(0, 200)}`);
    void A;
}

describe('cutover pool-key lease (keep)', () => {
    test('connect fails and the socket closes: the lease is released, no socket left', async () => {
        const A = makeSession('cutover-cand-clean');
        await seed(A);
        w.server.scriptRpc({ session: A, method: 'getMe' }, { error: 'RPC_CALL_FAIL' });
        await cutoverFailsAtGetMe(A);
        expect(w.server.openSockets(A)).toBe(0);
        const doc = await readLease(w.db, NEW);
        expect(!doc?.holder || doc.until.getTime() <= Date.now()).toBe(true);
    });
});

pinnedBug('N4', 'unverified close keeps the lease', '1', async () => {
    const A = makeSession('cutover-cand-n4');
    await seed(A);
    w.server.scriptRpc({ session: A, method: 'getMe' }, { error: 'RPC_CALL_FAIL' });
    w.server.scriptDestroy(A, { throws: 'destroy failed' });
    w.server.scriptDestroy(A, { throws: 'sender disconnect failed' }, { sender: true });
    await cutoverFailsAtGetMe(A);
    must(w.server.openSockets(A) === 1, "N4-setup", `expected the unverified socket to stay open, got ${w.server.openSockets(A)}`);
    const doc = await readLease(w.db, NEW);
    const held = !!doc?.holder && doc.until.getTime() > Date.now();
    must(held, 'N4', `socket still open on the pool key but the cms lease was released (holder=${doc?.holder?.kind ?? 'none'})`);
}, /\[N4\] socket still open/);

pinnedBug('N3', 'cutover refuses a candidate whose backup fails', '7', async () => {
    const A = makeSession('cutover-cand-n3');
    await seed(A); // no users row for NEW: no backup exists and none can be stored (no_users_row)
    const err = await svc.updateClientSession('new-main-session', NEW, CLIENT).then(() => null, (e: Error) => e);
    const client: any = await clientModel.collection.findOne({ clientId: CLIENT });
    must(client, 'N3-setup', 'client row missing');
    must(w.server.log.some((e) => e.type === 'rpc' && e.detail === 'getMe'), 'N3-setup', `cutover never reached the candidate: ${err?.message}`);
    const users = await w.userModel.collection.find({ mobile: NEW, expired: { $ne: true } }).toArray();
    must(!(client.mobile === NEW && users.length === 0), 'N3', `cutover committed ${NEW.slice(-4)} as main with no working backup`);
}, /\[N3\] cutover committed/);
