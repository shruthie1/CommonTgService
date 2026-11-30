/**
 * key/health-check-uses-pool-session (design 9.3, `keep`): the 2026-11-30 false-dead incident. The health check tests
 * the POOL key; a dead users backup never retires a live pool row.
 *
 * Real: BufferClientService.runHealthCheck and checkPoolSession, the pool-in-use read, the CMS lease, connectionManager,
 * deactivateClient + retire guard, UsersService, all on the in-memory replica set. Edges: GramJS (fake server),
 * organic activity and channel listing (Telegram traffic, not a verdict), `sleep`, the setup registry.
 * Old mocks kept: pool-session-check.spec.ts (mocked db and connection manager; not closure evidence).
 */
jest.mock('telegram', () => ({
    ...jest.requireActual('telegram'),
    TelegramClient: jest.requireActual('../support/fake-telegram').FakeTelegramClient,
}));
jest.mock('telegram/Helpers', () => ({ ...jest.requireActual('telegram/Helpers'), sleep: jest.fn(() => Promise.resolve()) }));
jest.mock('../../components/shared/organic-activity', () => ({
    ...jest.requireActual('../../components/shared/organic-activity'),
    performOrganicActivity: jest.fn(async () => undefined),
}));
jest.mock('../../utils/telegram-utils/channelinfo', () => ({ channelInfo: jest.fn(async () => ({ ids: new Array(260).fill('c') })) }));
jest.mock('../../utils/bot-notice', () => ({ sendBotNotice: jest.fn(() => Promise.resolve({ sent: true })) }));

import { connectionManager } from '../../components/Telegram/utils/connection-manager';
import { CmsWorld, resetWorld, startCmsWorld, stopCmsWorld } from '../support/cms-world';
import { keyIdOf, makeSession } from '../support/fake-telegram';
import { readLease } from '../support/lease-docs';

const MOBILE = '919000001111';
let w: CmsWorld;

beforeAll(async () => { w = await startCmsWorld('reg_health_check'); }, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => {
    await resetWorld(w);
    (w.buffer as any).telegramService = { hasActiveClientSetup: () => false, getActiveClientSetupMobiles: () => [], getActiveClientSetup: () => undefined };
    (w.buffer as any).botsService = { sendMessageByCategory: jest.fn(async () => undefined) };
});
afterEach(async () => { await connectionManager.unregisterClient(MOBILE).catch(() => undefined); });

async function seed(pool: string, backup: string): Promise<void> {
    await w.bufferModel.collection.insertOne({
        mobile: MOBILE, session: pool, status: 'active', inUse: false, clientId: 'regclient3', tgId: '777003',
        channels: 300, warmupPhase: 'session_rotated', availableDate: '2026-01-01',
    } as any);
    await w.userModel.collection.insertOne({ mobile: MOBILE, session: backup, expired: false, tgId: '777003' } as any);
}

const row = () => w.bufferModel.collection.findOne({ mobile: MOBILE }) as Promise<any>;
const touched = (s: string) => w.server.log.filter((e) => e.keyId === keyIdOf(s) && (e.type === 'connect' || e.type === 'connect_refused'));

test('dead users backup, live pool key: the check passes on the pool key and the row stays active (keep)', async () => {
    const A = makeSession('hc-pool');
    const B = makeSession('hc-backup');
    w.server.addAccount(MOBILE, [A, B]);
    w.server.killKey(B, 'AUTH_KEY_UNREGISTERED');
    await seed(A, B);
    const out = await (w.buffer as any).runHealthCheck(MOBILE);
    expect(out).toMatchObject({ passed: true, performed: true, reason: 'pool_session_ok' });
    expect(touched(A).length).toBeGreaterThan(0);
    const r = await row();
    expect(r.status).toBe('active');
    expect(r.session).toBe(A);
    expect(w.server.openSockets()).toBe(0);
    // The CMS lease is not left held after the check.
    const lease = await readLease(w.db, MOBILE);
    expect(!lease?.holder || lease.until.getTime() <= Date.now()).toBe(true);
});

test('operator checkPoolSession on the same account reports alive and never connects the users backup first (keep)', async () => {
    const A = makeSession('hc-pool-2');
    const B = makeSession('hc-backup-2');
    w.server.addAccount(MOBILE, [A, B]);
    w.server.killKey(B, 'AUTH_KEY_UNREGISTERED');
    await seed(A, B);
    const out = await w.buffer.checkPoolSession(MOBILE);
    expect(out.result).toBe('alive');
    const first = w.server.log.find((e) => e.type === 'connect' || e.type === 'connect_refused');
    expect(first?.keyId).toBe(keyIdOf(A));
    expect((await row()).status).toBe('active');
});

test('dead pool key: the check retires the row on pool evidence; the users row is not the evidence (keep)', async () => {
    const A = makeSession('hc-pool-dead');
    const B = makeSession('hc-backup-live');
    w.server.addAccount(MOBILE, [A, B]);
    w.server.killKey(A, 'AUTH_KEY_UNREGISTERED');
    await seed(A, B);
    const out = await (w.buffer as any).runHealthCheck(MOBILE);
    expect(out).toMatchObject({ passed: false, performed: true, permanent: true });
    expect((await row()).status).toBe('inactive');
});

test('pool key held by a live lease: skipped, no socket, row untouched (keep)', async () => {
    const A = makeSession('hc-pool-held');
    const B = makeSession('hc-backup-held');
    w.server.addAccount(MOBILE, [A, B]);
    await seed(A, B);
    await w.db.collection('accountLeases').insertOne({
        _id: MOBILE as any, holder: { kind: 'live', owner: 'live:other:1:x', app: 'tg-aut' },
        until: new Date(Date.now() + 120_000), renewedAt: new Date(), fence: 1,
    });
    const out = await (w.buffer as any).runHealthCheck(MOBILE);
    expect(out.performed).toBe(false);
    expect(out.reason).toMatch(/^busy:/);
    expect(touched(A)).toHaveLength(0);
    expect((await row()).status).toBe('active');
});
