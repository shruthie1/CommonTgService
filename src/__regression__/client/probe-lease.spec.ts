/**
 * Swap-candidate SpamBot probe on the candidate's pool key (design 9.4 B2, B9; codex b2-r4 #2, cms-codex2 #1). `keep`:
 * fixed on 011a5372.
 *
 * Real: ClientService.findSafeSetupBufferCandidate -> isSpamSafeForSwap -> probeSpamBot, acquireCmsPoolLease on
 * accountLeases, connectionManager (build, late-connect teardown, teardown verdict), TelegramManager, UsersService and
 * BufferClientService on the in-memory replica set. Edges: GramJS (fake server; @SpamBot answers "Good news" when it is
 * messaged), the bot-notice transport.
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
import { readLease } from '../support/lease-docs';

const CAND = '919000001211';
const CLIENT = 'regclient12';
let w: CmsWorld;
let svc: any;

beforeAll(async () => {
    w = await startCmsWorld('reg_probe_lease');
    svc = new ClientService(createClientModel(w.ctx.connection) as any, { getActiveClientSetup: () => undefined } as any, w.buffer, w.users);
    svc.isInitialized = true;
}, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => {
    await resetWorld(w);
    connectionManager.takeTeardownFailure(CAND);
    // @SpamBot answers every /start with a clean verdict.
    const server = w.server as any;
    const append = server.appendOutbound.bind(server);
    server.appendOutbound = (mobile: string, chatId: string, text: string) => {
        const msg = append(mobile, chatId, text);
        if (/spambot/i.test(chatId)) setTimeout(() => w.server.deliver(mobile, chatId, 'Good news, no limits are currently applied to your account.'), 5);
        return msg;
    };
});
afterEach(async () => {
    w.server.releaseHung();
    await connectionManager.unregisterClient(CAND).catch(() => undefined);
});

/** Candidate with a pool key and only an EXPIRED users row: no live backup, so the probe runs on the pool key. */
async function seedCandidate(pool: string, users: Array<{ session: string; expired: boolean }> = []): Promise<any> {
    w.server.addAccount(CAND, [pool, ...users.map((u) => u.session).filter((s) => s !== pool)]);
    const row = { mobile: CAND, session: pool, status: 'active', inUse: false, clientId: CLIENT, tgId: '7001211', availableDate: '2026-01-01' };
    await w.bufferModel.collection.insertOne(row as any);
    for (const u of users) await w.userModel.collection.insertOne({ mobile: CAND, session: u.session, expired: u.expired, tgId: '7001211' } as any);
    return row;
}

function budget(spentMs = 0): any {
    return { clientId: CLIENT, remaining: 3, spentMs, skipped: [] };
}

async function until(cond: () => boolean | Promise<boolean>, ms = 15_000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (await cond()) return true;
        await new Promise((r) => setTimeout(r, 25));
    }
    return false;
}

const leaseHeld = async () => {
    const d = await readLease(w.db, CAND);
    return !!d?.holder && d.until.getTime() > Date.now();
};

describe('B9 probe swap candidates on the leased pool session (keep)', () => {
    test('no live backup: the probe connects the pool key under a CMS lease, never a users key, and leaves nothing open', async () => {
        const pool = makeSession('b9-pool');
        const expired = makeSession('b9-expired-backup');
        const row = await seedCandidate(pool, [{ session: expired, expired: true }]);
        let holderDuringProbe: string | undefined;
        const server = w.server as any;
        const rpc = server.rpc.bind(server);
        server.rpc = (sock: any, keyId: string, method: string) => {
            if (method === 'sendMessage' && holderDuringProbe === undefined) {
                void readLease(w.db, CAND).then((d) => { holderDuringProbe = d?.holder?.kind ?? 'none'; });
            }
            return rpc(sock, keyId, method);
        };
        const picked = await svc.findSafeSetupBufferCandidate([row], makeSession('b9-current-main'), budget());
        expect(picked?.mobile).toBe(CAND);
        expect(w.server.log.some((e) => e.type === 'rpc' && e.keyId === keyIdOf(pool) && e.detail === 'sendMessage')).toBe(true);
        expect(w.server.log.some((e) => e.type === 'connect' && e.keyId === keyIdOf(expired))).toBe(false);
        expect(await until(() => holderDuringProbe !== undefined)).toBe(true);
        expect(holderDuringProbe).toBe('cms');
        expect(await until(() => w.server.openSockets(pool) === 0)).toBe(true);
        expect(await until(async () => !(await leaseHeld()))).toBe(true);
        w.server.assertNoDuplicate('B9');
    }, 60_000);

    test('pool key held by a live lease: the candidate is skipped as busy and nothing connects', async () => {
        const pool = makeSession('b9-held');
        const row = await seedCandidate(pool, [{ session: makeSession('b9-held-expired'), expired: true }]);
        await w.db.collection('accountLeases').insertOne({
            _id: CAND as any, holder: { kind: 'live', owner: 'live:vm:1:b9', app: 'tg-aut' },
            until: new Date(Date.now() + 120_000), renewedAt: new Date(), fence: 1,
        });
        const b = budget();
        const picked = await svc.findSafeSetupBufferCandidate([row], makeSession('b9-current-main-2'), b);
        expect(picked).toBeNull();
        expect(b.moreCandidatesPending).toBe(true);
        expect(w.server.log.some((e) => e.type === 'connect')).toBe(false);
        expect((await readLease(w.db, CAND))?.holder?.kind).toBe('live');
    }, 60_000);
});

describe('B2 late probe connect: teardown verdict before the lease is released (keep)', () => {
    // The probe gets a 9 s budget (the minimum is 8 s) and the pool connect hangs past it; the connect then lands late.
    async function lateConnect(opts: { destroyFails: boolean }): Promise<string> {
        const pool = makeSession(`b2-pool-${opts.destroyFails}`);
        const row = await seedCandidate(pool, [{ session: makeSession(`b2-exp-${opts.destroyFails}`), expired: true }]);
        w.server.scriptConnect(pool, { hang: true, times: 1 });
        if (opts.destroyFails) {
            w.server.scriptDestroy(pool, { throws: 'destroy failed' });
            w.server.scriptDestroy(pool, { throws: 'sender disconnect failed' }, { sender: true });
        }
        const picked = await svc.findSafeSetupBufferCandidate([row], makeSession(`b2-main-${opts.destroyFails}`), budget(45_000 - 9_000));
        expect(picked).toBeNull(); // connect timed out: rejected
        expect(w.server.hungCount()).toBe(1);
        expect(await leaseHeld()).toBe(true); // held while the connect may still land
        w.server.releaseHung();
        return pool;
    }

    test('the late connect is closed: the lease is released after the socket closed', async () => {
        // Order (codex r4 #2): release writes until=$$NOW (same host clock), so the release time must not precede the close.
        const closes: number[] = [];
        const server = w.server as any;
        const close = server.closeSocket.bind(server);
        server.closeSocket = (sock: any, why: string) => { if (sock?.open) closes.push(Date.now()); return close(sock, why); };
        const pool = await lateConnect({ destroyFails: false });
        expect(await until(() => w.server.log.some((e) => e.type === 'connect' && e.keyId === keyIdOf(pool)))).toBe(true);
        expect(await until(async () => w.server.openSockets(pool) === 0 && !(await leaseHeld()))).toBe(true);
        const doc = await readLease(w.db, CAND);
        expect(doc?.holder ?? null).toBeNull();
        expect(closes.length).toBeGreaterThan(0);
        expect(doc!.until.getTime()).toBeGreaterThanOrEqual(closes[closes.length - 1]);
        w.server.assertNoDuplicate('B2');
    }, 60_000);

    test('the late connect cannot be verified closed: the lease is left held (abandoned to its TTL), never released', async () => {
        const pool = await lateConnect({ destroyFails: true });
        expect(await until(() => w.server.log.some((e) => e.type === 'connect' && e.keyId === keyIdOf(pool)))).toBe(true);
        // Let the late teardown run and its verdict land.
        await until(() => false, 1_000);
        expect(w.server.openSockets(pool)).toBe(1);
        const doc = await readLease(w.db, CAND);
        expect(doc?.holder?.kind).toBe('cms');
        expect(doc!.until.getTime()).toBeGreaterThan(Date.now());
    }, 60_000);
});
