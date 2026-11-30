/**
 * Old main returned after AUTH_KEY_DUPLICATED (design 9.3 swap row, 9.4 N5, N7, N8).
 *
 * Real: ClientService.handleReplacedClient, BufferClientService, UsersService, role-event writer, all on the in-memory
 * replica set (cms-world.ts). Edges only: GramJS (fake server), the bot-notice transport (captured, not decided), and
 * Bot notices are captured with the row state at send time (N7).
 * The 777000 login runs for real since stage-0 session 3 (codex r1 P1): real TelegramService.createNewSession connects
 * the backup through the connection manager (real verdict) and the fake server mints the new key (rules 13-14).
 * Not stubbed: the collision branch, the fresh-key checks (sameSessionKey), the pool return and its status.
 *
 * Old mocks kept: degraded-swap.regression.spec.ts and swap-retire-guard.spec.ts cover the same branch with mocked
 * collaborators; they are not closure evidence (9.2).
 */
jest.mock('telegram', () => ({
    ...jest.requireActual('telegram'),
    TelegramClient: jest.requireActual('../support/fake-telegram').FakeTelegramClient,
}));
jest.mock('telegram/Helpers', () => ({ ...jest.requireActual('telegram/Helpers'), sleep: jest.fn(() => Promise.resolve()) }));
const notices: Array<{ title?: string; summary?: string; severity?: string; rowAtSend?: any }> = [];
jest.mock('../../utils/bot-notice', () => ({
    // The pool row is read (and awaited) while the notice is being sent: what a reader sees at alert time (N7).
    sendBotNotice: jest.fn(async (_channel: string, message: any) => {
        const rowAtSend = await (global as any).__rowAtNotice?.();
        notices.push({ ...message, rowAtSend });
        return { sent: true };
    }),
}));

import { ClientService } from '../../components/clients/client.service';
import { TelegramService } from '../../components/Telegram/Telegram.service';
import { createClientModel } from '../../components/__tests__/api-test-helpers';
import { connectionManager } from '../../components/Telegram/utils/connection-manager';
import { CmsWorld, resetWorld, startCmsWorld, stopCmsWorld } from '../support/cms-world';
import { keyIdOf, makeSession } from '../support/fake-telegram';
import { must, pinnedBug } from '../support/pinned-bug';

const OLD = '919000000711';
const CLIENT = 'regclient1';
let w: CmsWorld;
let clientModel: ReturnType<typeof createClientModel>;
let login: jest.Mock;
let svc: any;

beforeAll(async () => {
    w = await startCmsWorld('reg_key_collision');
    clientModel = createClientModel(w.ctx.connection);
}, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => {
    await resetWorld(w);
    notices.length = 0;
    const tg = new TelegramService(w.users, null as any, null as any, w.buffer, null as any);
    login = jest.fn((mobile: string) => tg.createNewSession(mobile));
    svc = new ClientService(clientModel as any, { createNewSession: login } as any, w.buffer, w.users);
    (global as any).__rowAtNotice = () => w.bufferModel.collection.findOne({ mobile: OLD });
});
afterEach(async () => { await connectionManager.unregisterClient(OLD).catch(() => undefined); });

/** The old main: pool key DUP (dead after the collision), users backup B (live, distinct). */
async function seedOldMain(opts: { backup?: string | null } = {}): Promise<{ dup: string; backup: string | null }> {
    const dup = makeSession('collision-dup');
    const backup = opts.backup === undefined ? makeSession('collision-backup') : opts.backup;
    w.server.addAccount(OLD, backup ? [dup, backup] : [dup]);
    w.server.killKey(dup, 'AUTH_KEY_DUPLICATED');
    await w.bufferModel.collection.insertOne({
        mobile: OLD, session: dup, status: 'active', inUse: true, clientId: CLIENT, tgId: '777001',
        channels: 300, availableDate: '2026-01-01', warmupPhase: 'session_rotated',
    } as any);
    if (backup) await w.userModel.collection.insertOne({ mobile: OLD, session: backup, expired: false, tgId: '777001' } as any);
    return { dup, backup };
}

async function replace(dup: string, days = 3): Promise<void> {
    const existing = { clientId: CLIENT, mobile: OLD, session: dup, name: 'Reg', dbcoll: 'reg' } as any;
    await svc.handleReplacedClient(existing, OLD, false, true, days, 'AUTH_KEY_DUPLICATED', { swappedAt: new Date(), persona: 'reg' });
}

async function roleEvents(): Promise<any[]> {
    // recordAccountRoleEventSoon is fire-and-forget: wait for the write.
    for (let i = 0; i < 50; i++) {
        const rows = await w.db.collection('accountRoleEvents').find({ mobile: OLD }).toArray();
        if (rows.length) return rows;
        await new Promise((r) => setTimeout(r, 20));
    }
    return [];
}

const buf = () => w.bufferModel.collection.findOne({ mobile: OLD }) as Promise<any>;

describe('key collision return (keep)', () => {
    test('fresh key from the login: the old main returns active on the fresh key, never on the duplicated one', async () => {
        const { dup } = await seedOldMain();
        const { backup } = { backup: (await w.userModel.collection.findOne({ mobile: OLD }))?.session };
        await replace(dup);
        const row = await buf();
        expect(login).toHaveBeenCalledTimes(1);
        expect(w.server.minted).toHaveLength(1);
        const fresh = w.server.minted[0].session;
        expect(row.status).toBe('active');
        expect(row.inUse).toBe(false);
        expect(row.session).toBe(fresh);
        expect(keyIdOf(fresh)).not.toBe(keyIdOf(dup));
        expect(keyIdOf(fresh)).not.toBe(keyIdOf(backup));
        // The login read its code on the users backup key (real connect verdict), never on the duplicated key.
        expect(w.server.log.some((e) => e.type === 'connect' && e.keyId === keyIdOf(backup))).toBe(true);
        expect(w.server.log.some((e) => e.type === 'connect' && e.keyId === keyIdOf(dup))).toBe(false);
        w.server.assertNoDuplicate('keep');
    });

    test('the users backup is the duplicated key: no login, the row is never returned active on that key', async () => {
        const dup = makeSession('collision-dup');
        await seedOldMain({ backup: dup });
        await replace(dup);
        expect(login).not.toHaveBeenCalled();
        const row = await buf();
        // Invariant (review 2026-11-30 LOW 8/9): never usable on the duplicated key. The status word is changes@8d below.
        expect(row.status === 'active' && keyIdOf(row.session) === keyIdOf(dup)).toBe(false);
        // The account is not expired: users row kept.
        expect(await w.userModel.collection.findOne({ mobile: OLD })).toMatchObject({ expired: false });
    });
});

describe('key collision return, status today (changes@8d: inactive -> needs_key, design 2 M1)', () => {
    test('the users backup is the duplicated key: the row is inactive on the duplicated key today (changes@8d)', async () => {
        const dup = makeSession('collision-dup');
        await seedOldMain({ backup: dup });
        await replace(dup);
        const row = await buf();
        expect(row.status).toBe('inactive');
        expect(row.session).toBe(dup);
    });
});

// Review 2026-11-30 LOW 8: N8 is two pins, one per stage. Each asserts what its stage must produce (needs_key with cause
// key_collision), not only the absence of today's wording.
pinnedBug('N8', 'event: key collision records needs_key with cause key_collision', '4', async () => {
    const { dup } = await seedOldMain({ backup: null });
    await replace(dup);
    const events = await roleEvents();
    must(events.length > 0, 'N8-setup', 'no role event written');
    const ev = events[events.length - 1];
    const text = JSON.stringify(ev);
    must(ev.event !== 'retired' && /needs_key/.test(text) && /key_collision/.test(text), 'N8',
        `collision recorded as event=${ev.event} reasonCode=${ev.reasonCode} by=${ev.by} (want needs_key + key_collision)`);
}, /\[N8\] collision recorded as event=retired/);

pinnedBug('N8', 'alert and role: the row is needs_key/key_collision and the alert says so, never inactive', '8', async () => {
    const { dup } = await seedOldMain({ backup: null });
    await replace(dup);
    const alert = notices.find((n) => n.title === 'Key collision');
    must(alert, 'N8-setup', 'no Key collision alert sent');
    const row = await buf();
    const wrong: string[] = [];
    if (/inactive/i.test(alert.summary ?? '') || !/needs[_ ]key|new key/i.test(alert.summary ?? '')) wrong.push(`alert says: ${alert.summary}`);
    if (row?.role !== 'needs_key' || row?.keyState !== 'key_collision') wrong.push(`row role=${row?.role} keyState=${row?.keyState} status=${row?.status}`);
    must(wrong.length === 0, 'N8', wrong.join('; '));
}, /^\[N8\] alert says: .*inactive/i);

pinnedBug('N7', 'alert follows the committed return', '8', async () => {
    const { dup } = await seedOldMain();
    await replace(dup, 40); // days > 35: the return writes status inactive
    const row = await buf();
    must(w.server.minted.length === 1, 'N7-setup', 'the real login did not mint a fresh key');
    const claim = notices.find((n) => n.title === 'Key collision' && /returned to pool/i.test(n.summary ?? ''));
    must(claim, 'N7-setup', 'no "returned to pool" alert sent');
    // Ordering, not wording (truthfulness is N8): when the alert went out, the return must already be committed, so
    // the row at send equals the final row on the fields the return writes.
    const atSend = claim.rowAtSend;
    const fields = ['status', 'inUse', 'session', 'availableDate', 'message'] as const;
    const diff = fields.filter((f) => JSON.stringify(atSend?.[f]) !== JSON.stringify(row?.[f]));
    must(diff.length === 0, 'N7', `alert "${claim.summary}" sent before the return committed: ${diff.map((f) => `${f} ${JSON.stringify(atSend?.[f])} -> ${JSON.stringify(row?.[f])}`).join(', ')}`);
}, /^\[N7\] alert .* sent before the return committed/);

pinnedBug('N5', 'transient backup error is retried, not stranded', '4', async () => {
    const { dup } = await seedOldMain();
    w.server.scriptRpc({ mobile: OLD, method: 'auth.SendCode' }, { error: 'TIMEOUT', times: 1 });
    await replace(dup);
    // Codex r3: the scripted transient error must be what failed the login (not an earlier, unrelated failure).
    must(w.server.log.some((e) => e.type === 'rpc' && e.detail === 'auth.SendCode'), 'N5-setup', 'the login never reached auth.SendCode');
    // Review 2026-11-30 MED 4: assert the recovery itself, not today's wording. The transient error has cleared (times: 1).
    // A recovery pass (today the only per-mobile entry that logs in a new key; the stage-4 KeyService replaces it in the
    // same commit) must mint a fresh key, store it on the row and leave the row usable again.
    const minted = w.server.minted.length;
    const out = await w.buffer.repairBackupForMobile(OLD);
    const row = await buf();
    const fresh = w.server.minted.slice(minted).map((m) => m.session);
    // Codex r4 #6: the row's pool key must be one of the keys this recovery minted, and live.
    const recovered = fresh.some((m) => keyIdOf(m) === keyIdOf(row?.session)) && row?.status === 'active' && row?.inUse === false
        && keyIdOf(row.session) !== keyIdOf(dup) && w.server.keyState(row.session).state === 'live';
    must(recovered, 'N5', `row stranded: status=${row?.status} minted=${fresh.length} repair=${out.result} (${out.detail})`);
    w.server.assertNoDuplicate('N5-setup');
}, /\[N5\] row stranded/);

// Design 9.4 A0.9 (M1 needs_key -> cooldown): an old main repaired out of swap limbo keeps its swap cooldown,
// cooldown end = max(swap cooldown end, now). Today the row is stranded (N5), so it never comes back at all.
// LIMIT (codex r4 #4): until N5 flips this reaches only the stranding, not the cooldown rule. Not closure evidence for
// the cooldown until a recovery path exists.
pinnedBug('A0.9', 'old main repaired from limbo keeps its swap cooldown', '4', async () => {
    const { dup } = await seedOldMain();
    w.server.scriptRpc({ mobile: OLD, method: 'auth.SendCode' }, { error: 'TIMEOUT', times: 1 });
    const days = 3;
    await replace(dup, days);
    must(w.server.log.some((e) => e.type === 'rpc' && e.detail === 'auth.SendCode'), 'A0.9-setup', 'the login never reached auth.SendCode');
    const swapCooldownEnd = new Date(Date.now() + days * 86_400_000).toISOString().split('T')[0];
    await w.buffer.repairBackupForMobile(OLD);
    const row: any = await buf();
    const until = String(row?.cooldownUntil ? new Date(row.cooldownUntil).toISOString().split('T')[0] : row?.availableDate ?? '');
    must(row?.status === 'active' && row?.inUse === false && until >= swapCooldownEnd, 'A0.9',
        `old main not back in its swap cooldown: status=${row?.status} until=${until} swapEnd=${swapCooldownEnd}`);
}, /\[A0\.9\] old main not back in its swap cooldown: status=inactive/);
