/**
 * Review 2026-11-30 HIGH 1: the other two callers that compare a users session to the pool / main session. A
 * re-serialised alias of the pool key (same auth key, other string) must never count as the distinct backup.
 *
 * Real: BufferClientService.repairBackupForMobile (base-client ~5058) and ClientService.assertDistinctUserBackupSession
 * (client.service ~3285, via getOrEnsureDistinctUsersBackupSession), the real new login on the pool client, the CMS lease
 * and UsersService on the in-memory replica set. Edge: GramJS (fake server).
 */
jest.mock('telegram', () => ({
    ...jest.requireActual('telegram'),
    TelegramClient: jest.requireActual('../support/fake-telegram').FakeTelegramClient,
}));
jest.mock('../../utils/bot-notice', () => ({ sendBotNotice: jest.fn(() => Promise.resolve({ sent: true })) }));

import { ClientService } from '../../components/clients/client.service';
import { createClientModel } from '../../components/__tests__/api-test-helpers';
import { connectionManager } from '../../components/Telegram/utils/connection-manager';
import { CmsWorld, resetWorld, startCmsWorld, stopCmsWorld } from '../support/cms-world';
import { keyIdOf, makeSession } from '../support/fake-telegram';

const MOBILE = '919000001611';
let w: CmsWorld;

beforeAll(async () => { w = await startCmsWorld('reg_alias_backup'); }, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => { await resetWorld(w); });
afterEach(async () => { await connectionManager.unregisterClient(MOBILE).catch(() => undefined); });

async function seed(name: string): Promise<{ pool: string; alias: string }> {
    const pool = makeSession(name);
    const alias = makeSession(name, { port: 80 });
    expect(alias).not.toBe(pool);
    expect(keyIdOf(alias)).toBe(keyIdOf(pool));
    w.server.addAccount(MOBILE, [pool]);
    await w.bufferModel.collection.insertOne({ mobile: MOBILE, session: pool, status: 'active', inUse: false, clientId: 'c1', tgId: '7001611' } as any);
    await w.userModel.collection.insertOne({ mobile: MOBILE, session: alias, expired: false, tgId: '7001611' } as any);
    return { pool, alias };
}

const liveKeys = async () => (await w.userModel.collection.find({ mobile: MOBILE, expired: { $ne: true } }).toArray()).map((r: any) => keyIdOf(r.session));

describe('alias of the pool key is not a backup (keep)', () => {
    test('repairBackupForMobile: the users row holds an alias of the pool key: a fresh key is logged in and verified, the alias never connects as the backup', async () => {
        const { pool } = await seed('alias-repair');
        const r = await w.buffer.repairBackupForMobile(MOBILE);
        w.server.assertNoDuplicate('alias-repair');
        expect(r.result).toBe('repaired');
        expect(r.newSessionOk).toBe(true);
        expect(w.server.minted).toHaveLength(1);
        const minted = w.server.minted[0].session;
        expect(await liveKeys()).toContain(keyIdOf(minted));
        expect(await liveKeys()).not.toContain(keyIdOf(pool));
    }, 60_000);

    test('assertDistinctUserBackupSession (old main returned to the pool): an alias row is replaced, the returned backup is another key', async () => {
        const { pool } = await seed('alias-return');
        const svc: any = new ClientService(createClientModel(w.ctx.connection) as any, { getActiveClientSetup: () => undefined } as any, w.buffer, w.users);
        const user = await svc.assertDistinctUserBackupSession(MOBILE, pool);
        w.server.assertNoDuplicate('alias-return');
        expect(keyIdOf(user.session)).not.toBe(keyIdOf(pool));
        expect(await liveKeys()).not.toContain(keyIdOf(pool));
    }, 60_000);
});
