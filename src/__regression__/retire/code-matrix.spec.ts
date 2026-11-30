/**
 * retire/code-matrix (design 9.3): every contracts/error-classes.json text case through the three CMS callers that can
 * retire a pool row. The expected verdict is today's behaviour (011a5372); the design verdict differs only where a
 * case carries a CMS pin (P1, stage 4).
 *   health  : the pool key A fails its health-check connect with the text. Retire iff key_dead or account_dead.
 *   backup  : the default connect on a distinct users backup B fails. A session-scoped failure on B says nothing about A.
 *             Retire iff account_dead.
 *   unknown : expireAccount(mobile, text) with no evidence. Retire iff account_dead.
 * key_collision (AUTH_KEY_DUPLICATED) never retires.
 *
 * Real: runHealthCheck, connectionManager.handleConnectionError, isPermanentError, UsersService.expireAccount, the retire
 * guard (decidePoolRetire), deactivateClient, all on the in-memory replica set. Edges: GramJS (fake server), organic
 * activity, channel listing, bot notices, `sleep`.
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
import { readContract } from '../support/contracts';
import { CmsWorld, resetWorld, startCmsWorld, stopCmsWorld } from '../support/cms-world';
import { makeSession, keyIdOf } from '../support/fake-telegram';

const MOBILE = '919000001411';
let w: CmsWorld;

beforeAll(async () => { w = await startCmsWorld('reg_code_matrix'); }, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => {
    await resetWorld(w);
    (w.buffer as any).telegramService = { hasActiveClientSetup: () => false, getActiveClientSetupMobiles: () => [], getActiveClientSetup: () => undefined };
    (w.buffer as any).botsService = { sendMessageByCategory: jest.fn(async () => undefined) };
});
afterEach(async () => { await connectionManager.unregisterClient(MOBILE).catch(() => undefined); });

type Case = { id: string; class: string; message: string; raw?: string; pin?: { cms?: { id: string; stage: string; today: string } } };
const cases = (readContract('error-classes.json').cases as Case[]).filter((c) => !c.raw);

/** Today's CMS class: the CMS pin's `today` where there is one ("transient" / "permanent"), else the contract class. */
const todayDead = (c: Case) => (c.pin?.cms ? c.pin.cms.today === 'permanent' : c.class === 'key_dead' || c.class === 'account_dead');
const expected = {
    health: (c: Case) => c.class !== 'key_collision' && todayDead(c),
    backup: (c: Case) => c.class === 'account_dead',
    unknown: (c: Case) => c.class === 'account_dead',
};

async function seed(pool: string, backup: string): Promise<void> {
    await w.bufferModel.collection.insertOne({
        mobile: MOBILE, session: pool, status: 'active', inUse: false, clientId: 'regclient4', tgId: '777004',
        channels: 300, warmupPhase: 'session_rotated', availableDate: '2026-01-01',
    } as any);
    await w.userModel.collection.insertOne({ mobile: MOBILE, session: backup, expired: false, tgId: '777004' } as any);
}

const retired = async () => ((await w.bufferModel.collection.findOne({ mobile: MOBILE })) as any).status !== 'active';

const callers: Record<keyof typeof expected, (c: Case, n: number) => Promise<void>> = {
    health: async (c, n) => {
        const A = makeSession(`cm-h-pool-${n}`);
        const B = makeSession(`cm-h-backup-${n}`);
        w.server.addAccount(MOBILE, [A, B]);
        w.server.killKey(A, c.message);
        await seed(A, B);
        await (w.buffer as any).runHealthCheck(MOBILE).catch(() => undefined);
        // Codex r1 #6: the case must reach the pool key on Telegram (no earlier refusal passes a keep row vacuously).
        expect(w.server.log.some((e) => (e.type === 'connect_refused' || e.type === 'connect') && e.keyId === keyIdOf(A))).toBe(true);
    },
    backup: async (c, n) => {
        const A = makeSession(`cm-b-pool-${n}`);
        const B = makeSession(`cm-b-backup-${n}`);
        w.server.addAccount(MOBILE, [A, B]);
        w.server.killKey(B, c.message);
        await seed(A, B);
        await connectionManager.getClient(MOBILE, { autoDisconnect: false, handler: false }).catch(() => undefined);
        // The failure must have come from the backup connect, not from an earlier refusal.
        expect(w.server.log.some((e) => (e.type === 'connect_refused' || e.type === 'connect') && e.keyId === keyIdOf(B))).toBe(true);
    },
    unknown: async (c, n) => {
        const A = makeSession(`cm-u-pool-${n}`);
        const B = makeSession(`cm-u-backup-${n}`);
        w.server.addAccount(MOBILE, [A, B]);
        await seed(A, B);
        await w.users.expireAccount(MOBILE, c.message);
    },
};

for (const caller of Object.keys(callers) as Array<keyof typeof expected>) {
    describe(`retire code matrix: ${caller}`, () => {
        cases.forEach((c, n) => {
            const want = expected[caller](c);
            test(`${c.id} (${c.class}) -> ${want ? 'retire' : 'keep'}${c.pin?.cms ? ` [today per CMS pin ${c.pin.cms.id}, stage ${c.pin.cms.stage}]` : ''}`, async () => {
                await callers[caller](c, n);
                expect({ id: c.id, retired: await retired() }).toEqual({ id: c.id, retired: want });
            }, 30_000);
        });
    });
}
