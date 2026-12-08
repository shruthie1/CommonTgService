/**
 * Raw-user maintenance never opens a pool mobile's session (design 9.4 B10; hotfix 2026-11-30 pool exclusion). `keep`.
 *
 * Real: AccountMaintenanceService.processEligibleUsers -> findEligibleUsers (pool exclusion over BufferClientService and
 * PromoteClientService findAll), UsersService on the in-memory replica set. Edges: GramJS (fake server), channel
 * services (not reached for these rows).
 */
jest.mock('telegram', () => ({
    ...jest.requireActual('telegram'),
    TelegramClient: jest.requireActual('../support/fake-telegram').FakeTelegramClient,
}));
jest.mock('../../utils/bot-notice', () => ({ sendBotNotice: jest.fn(() => Promise.resolve({ sent: true })) }));

import { AccountMaintenanceService } from '../../control-plane/maintenance/account-maintenance.service';
import { connectionManager } from '../../components/Telegram/utils/connection-manager';
import { CmsWorld, resetWorld, startCmsWorld, stopCmsWorld } from '../support/cms-world';
import { makeSession } from '../support/fake-telegram';

const BUF = '919000001511';
const PROM = '919000001512';
const DAY = 86_400_000;
let w: CmsWorld;

beforeAll(async () => { w = await startCmsWorld('reg_pool_exclusion'); }, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => { await resetWorld(w); });
afterEach(async () => {
    for (const m of [BUF, PROM]) await connectionManager.unregisterClient(m).catch(() => undefined);
});

test('B10 banned buffer and promote pool mobiles with stale users rows: nothing is processed, no key connects, pool docs stay active', async () => {
    const keys: Record<string, string> = {};
    for (const [mobile, coll] of [[BUF, w.bufferModel], [PROM, w.promoteModel]] as const) {
        const pool = makeSession(`b10-pool-${mobile}`);
        const backup = makeSession(`b10-backup-${mobile}`);
        keys[mobile] = backup;
        w.server.addAccount(mobile, [pool, backup]);
        w.server.setAccountState(mobile, 'banned');
        await (coll as any).collection.insertOne({ mobile, session: pool, status: 'active', inUse: false, tgId: `70${mobile.slice(-5)}` });
        // Eligible by age: created 20 days ago, untouched for 10.
        await w.userModel.collection.insertOne({
            mobile, session: backup, expired: false, tgId: `70${mobile.slice(-5)}`,
            createdAt: new Date(Date.now() - 20 * DAY), updatedAt: new Date(Date.now() - 10 * DAY),
        } as any);
    }
    const engagement = { engageRandomChannel: jest.fn().mockResolvedValue(undefined) };
    const svc = new AccountMaintenanceService(w.users, null as any, null as any, w.buffer, w.promote, engagement as any);
    const r = await svc.processEligibleUsers(300, 0);
    expect(r).toEqual({ processed: 0, skipped: false });
    expect(engagement.engageRandomChannel).not.toHaveBeenCalled();
    expect(w.server.log.some((e) => e.type === 'connect')).toBe(false);
    for (const [mobile, coll] of [[BUF, w.bufferModel], [PROM, w.promoteModel]] as const) {
        expect(((await (coll as any).collection.findOne({ mobile })) as any).status).toBe('active');
        expect(((await w.userModel.collection.findOne({ mobile })) as any).expired).toBe(false);
        expect(w.server.openSockets(keys[mobile])).toBe(0);
    }
    // Control: without the pool docs the same rows are eligible, so processed=0 above is the pool exclusion, not age.
    await w.bufferModel.collection.deleteMany({});
    await w.promoteModel.collection.deleteMany({});
    const eligible = await (svc as any).findEligibleUsers(300, 0);
    expect(eligible.map((u: any) => u.mobile).sort()).toEqual([BUF, PROM]);
});
