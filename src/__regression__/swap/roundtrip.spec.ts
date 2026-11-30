/**
 * Design 9.3 swap row: scenario swap/roundtrip (keep). A buffer becomes the main through the real cutover
 * (ClientService.updateClientSession), the old main goes back to the buffer pool, and the pool's pick query can pick
 * it again. Real ClientService, BufferClientService, UsersService, CMS lease and connection manager on the in-memory
 * replica set; fake Telegram. Edges only: bot notices (captured), the pacing sleep, and the active-setup cache (data).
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

const OLD = '919000000911';
const NEW = '919000000912';
const CLIENT = 'regclient9';
let w: CmsWorld;
let clientModel: ReturnType<typeof createClientModel>;
let svc: any;

beforeAll(async () => {
    w = await startCmsWorld('reg_swap_roundtrip');
    clientModel = createClientModel(w.ctx.connection);
}, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => { await resetWorld(w); });
afterEach(async () => {
    await connectionManager.unregisterClient(NEW).catch(() => undefined);
    await connectionManager.unregisterClient(OLD).catch(() => undefined);
});

test('swap/roundtrip: buffer becomes main, old main returns to the pool active and not in use', async () => {
    const oldKey = makeSession('rt-old-pool');
    const oldBackup = makeSession('rt-old-backup');
    const cand = makeSession('rt-cand-pool');
    const candBackup = makeSession('rt-cand-backup');
    w.server.addAccount(OLD, [oldKey, oldBackup]);
    w.server.addAccount(NEW, [cand, candBackup]);
    await clientModel.collection.insertOne({ clientId: CLIENT, mobile: OLD, session: oldKey, name: 'Reg', username: 'reg', dbcoll: 'reg' } as any);
    await w.bufferModel.collection.insertMany([
        { mobile: OLD, session: oldKey, status: 'active', inUse: true, clientId: CLIENT, tgId: '777011', channels: 300, availableDate: '2026-01-01', warmupPhase: 'session_rotated', createdAt: new Date('2026-01-01') },
        { mobile: NEW, session: cand, status: 'active', inUse: false, clientId: CLIENT, tgId: '777012', channels: 300, availableDate: '2026-01-01', warmupPhase: 'session_rotated', createdAt: new Date('2026-01-01') },
    ] as any);
    await w.userModel.collection.insertMany([
        { mobile: OLD, session: oldBackup, expired: false, tgId: '777011' },
        { mobile: NEW, session: candBackup, expired: false, tgId: '777012' },
    ] as any);
    const setup = { clientId: CLIENT, existingMobile: OLD, newMobile: NEW, archiveOld: true, formalities: false, days: 0, reason: 'regression', candidateSession: cand };
    svc = new ClientService(clientModel as any, { getActiveClientSetup: () => setup, clearActiveClientSetup: () => undefined } as any, w.buffer, w.users);
    svc.isInitialized = true;

    await svc.updateClientSession('new-main-session', NEW, CLIENT);

    const client: any = await clientModel.collection.findOne({ clientId: CLIENT });
    const bOld: any = await w.bufferModel.collection.findOne({ mobile: OLD });
    const bNew: any = await w.bufferModel.collection.findOne({ mobile: NEW });
    expect(client.mobile).toBe(NEW);
    expect(client.session).toBe('new-main-session');
    expect(bNew).toMatchObject({ status: 'active', inUse: true });
    expect(bOld).toMatchObject({ status: 'active', inUse: false });
    expect(bOld.session).toBe(oldKey);
    expect(w.server.keyState(oldKey).state).toBe('live');
    expect((await w.userModel.collection.findOne({ mobile: OLD }))?.session).toBe(oldBackup);

    // Picked again: the real swap-candidate query (no busy list, so it must exclude the new main by itself) returns
    // the old main once its availableDate is due, and never the new main.
    const due = (bOld.availableDate as string) > '2026-01-01' ? bOld.availableDate : '2026-01-01';
    const picked = await w.buffer.executeQuery({ ...svc.buildEligibleBufferQuery(CLIENT, { $nin: [] }), availableDate: { $lte: due } }, { availableDate: 1 }, 10);
    expect(picked.map((d: any) => d.mobile)).toEqual([OLD]);
    expect(w.server.openSockets()).toBe(0);
    for (const m of [OLD, NEW]) {
        const l = await readLease(w.db, m);
        expect(!l?.holder || l.until.getTime() <= Date.now()).toBe(true);
    }
    w.server.assertNoDuplicate('keep');
});
