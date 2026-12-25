/**
 * Backup (users) key exclusion (design 9.4 D1.3, D5.2). Both pinned: no lease guards a users key today.
 *
 * Real: UsersService.defaultConnectVerdict, connectionManager, BaseClientService.createVerifiedSessionClient (a
 * standalone connect on the backup key, then destroy), the lease filters, on the in-memory replica set. Edge: GramJS (fake server; two open
 * sockets on one key is AUTH_KEY_DUPLICATED, rule 4). Two CMS processes = two module registries (jest.isolateModules).
 */
jest.mock('telegram', () => ({
    ...jest.requireActual('telegram'),
    TelegramClient: jest.requireActual('../support/fake-telegram').FakeTelegramClient,
}));
jest.mock('telegram/Helpers', () => ({ ...jest.requireActual('telegram/Helpers'), sleep: jest.fn(() => Promise.resolve()) }));

import { connectionManager } from '../../components/Telegram/utils/connection-manager';
import { createClientModel } from '../../components/__tests__/api-test-helpers';
import { CmsWorld, resetWorld, startCmsWorld, stopCmsWorld } from '../support/cms-world';
import { FakeTelegramClient, makeSession } from '../support/fake-telegram';
import { must, pinnedBug } from '../support/pinned-bug';

const MOBILE = '919000001211';
let w: CmsWorld;
let clientModel: ReturnType<typeof createClientModel>;

beforeAll(async () => {
    w = await startCmsWorld('reg_backup_key');
    clientModel = createClientModel(w.ctx.connection);
}, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => { await resetWorld(w); });
afterEach(async () => { await connectionManager.unregisterClient(MOBILE).catch(() => undefined); });

/** A second CMS process: its own module registry, same database. */
function secondCmsBufferService(): any {
    let Svc: any;
    jest.isolateModules(() => {
        Svc = require('../../components/buffer-clients/buffer-client.service').BufferClientService;
        // The isolated registry has its own fake-telegram module: point it at the same server (one Telegram).
        require('../support/fake-telegram').useFakeTelegram(w.server);
        // Its own RedisClient singleton too: Redis is an edge (codex r2 #1).
        require('../support/memory-redis').installMemoryRedis();
    });
    const N = null as any;
    const svc = new Svc(w.bufferModel as any, N, N, N, N, N, N, N, N);
    svc.usersService = w.users;
    return svc;
}

pinnedBug('D1.3', 'one backup key, one socket across processes', '1', async () => {
    const A = makeSession('d13-pool');
    const B = makeSession('d13-backup');
    w.server.addAccount(MOBILE, [A, B]);
    await w.bufferModel.collection.insertOne({ mobile: MOBILE, session: A, status: 'active', inUse: false } as any);
    await w.userModel.collection.insertOne({ mobile: MOBILE, session: B, expired: false } as any);
    // Explicit overlap (codex r3): each keepalive's getMe hangs while its socket is open. Release only after the second
    // process reached Telegram (both hung) or settled without it (a lease refusal: the fixed behaviour).
    w.server.scriptRpc({ session: B, method: 'getMe' }, { hang: true, times: 2 });
    const other = secondCmsBufferService();
    let settled = 0;
    // One standalone connect on the backup key, then destroy (what any standalone backup connect does).
    const touch = async (svc: any): Promise<void> => { const c = await svc.createVerifiedSessionClient(MOBILE, B); await c?.destroy(); };
    const runs = [touch(w.buffer), touch(other)].map((p) => Promise.resolve(p).finally(() => { settled++; }));
    const end = Date.now() + 15_000;
    while (Date.now() < end && !(w.server.hungCount() === 2 || (w.server.hungCount() === 1 && settled === 1))) {
        await new Promise((r) => setTimeout(r, 10));
    }
    must(w.server.hungCount() >= 1, 'D1.3-setup', 'no keepalive reached Telegram');
    w.server.releaseHung();
    await Promise.allSettled(runs);
    w.server.assertNoDuplicate('D1.3');
}, /\[D1\.3\] AUTH_KEY_DUPLICATED/);

async function divergentMain(withLiveLease: boolean): Promise<void> {
    // pool = A (bufferClients), clients = users = B: tg-aut runs the main on B.
    const A = makeSession(`d52-pool-${withLiveLease}`);
    const B = makeSession(`d52-main-${withLiveLease}`);
    w.server.addAccount(MOBILE, [A, B]);
    await w.bufferModel.collection.insertOne({ mobile: MOBILE, session: A, status: 'active', inUse: true, clientId: 'regclient4' } as any);
    await w.userModel.collection.insertOne({ mobile: MOBILE, session: B, expired: false } as any);
    await clientModel.collection.insertOne({ clientId: 'regclient4', mobile: MOBILE, session: B } as any);
    if (withLiveLease) {
        await w.db.collection('accountLeases').insertOne({
            _id: MOBILE as any, holder: { kind: 'live', owner: 'live:vm:1:x', app: 'tg-aut' },
            until: new Date(Date.now() + 120_000), renewedAt: new Date(), fence: 1,
        });
    }
    const tgAut = new FakeTelegramClient(B);
    await tgAut.connect();
    const err = await connectionManager.getClient(MOBILE, { autoDisconnect: false, handler: false }).then(() => null, (e: Error) => e);
    w.server.assertNoDuplicate('D5.2');
    // Review 2026-11-30 #6: no error, or a /held/ refusal; any other failure is not the fix.
    must(!err || /held/.test(err.message), 'D5.2-setup', `connect failed for another reason: ${err?.message?.slice(0, 200)}`);
}

pinnedBug('D5.2', 'pool=A, clients=users=B: CMS backup connect on B is refused, with a live mobile lease', '1',
    () => divergentMain(true), /\[D5\.2\] AUTH_KEY_DUPLICATED/);
pinnedBug('D5.2', 'pool=A, clients=users=B: CMS backup connect on B is refused, without a live mobile lease', '1',
    () => divergentMain(false), /\[D5\.2\] AUTH_KEY_DUPLICATED/);
