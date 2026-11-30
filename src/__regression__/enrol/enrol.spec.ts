/**
 * Design 9.3 Enrolment: enrol/pool-key-equals-users-key and enrol/no-second-holder (keep).
 * Real setAsBufferClient (eligibility filter, cross-pool guard, pool claim, enrolment lock), real connection manager and
 * CMS lease, fake Telegram. Edges only: the client list and channel info are plain data, and the pacing sleep resolves
 * at once (clock).
 */
jest.mock('telegram', () => ({
    ...jest.requireActual('telegram'),
    TelegramClient: jest.requireActual('../support/fake-telegram').FakeTelegramClient,
}));
jest.mock('telegram/Helpers', () => ({ ...jest.requireActual('telegram/Helpers'), sleep: () => Promise.resolve() }));

import { connectionManager } from '../../components/Telegram/utils/connection-manager';
import { CmsWorld, resetWorld, startCmsWorld, stopCmsWorld } from '../support/cms-world';
import { FakeTelegramClient, makeSession } from '../support/fake-telegram';
import { readLease } from '../support/lease-docs';
import { must, pinnedBug } from '../support/pinned-bug';

const MOBILE = '919000000811';
let w: CmsWorld;

beforeAll(async () => {
    w = await startCmsWorld('reg_enrol');
    (w.buffer as any).clientService = { findAll: async () => [{ clientId: 'c1', mobile: '919999999999' }] };
    (w.buffer as any).telegramService = { getChannelInfo: async () => ({ ids: [1, 2, 3] }) };
    (w.buffer as any).promoteClientService = w.promote;
}, 120_000);
afterAll(async () => { await stopCmsWorld(w); });
beforeEach(async () => { await resetWorld(w); });
afterEach(async () => { await connectionManager.unregisterClient(MOBILE).catch(() => undefined); });

async function seedEligibleUser(session: string): Promise<void> {
    await w.userModel.collection.insertOne({
        mobile: MOBILE, session, tgId: '7000001', expired: false, twoFA: false, lastActive: '2020-01-01', totalChats: 500,
    } as any);
}

describe('enrol/pool-key-equals-users-key (keep)', () => {
    test('enrolment writes the users key as the pool key, then frees the lease and the socket', async () => {
        const key = makeSession('enrol-key');
        w.server.addAccount(MOBILE, [key]);
        await seedEligibleUser(key);

        await w.buffer.setAsBufferClient(MOBILE, 'c1');

        const doc = await w.bufferModel.collection.findOne({ mobile: MOBILE });
        expect(doc?.session).toBe(key);
        expect(doc?.status).toBe('active');
        expect(doc?.clientId).toBe('c1');
        expect((await w.userModel.collection.findOne({ mobile: MOBILE }))?.session).toBe(key);
        expect(w.server.log.filter((e) => e.type === 'connect')).toHaveLength(1);
        expect(w.server.openSockets()).toBe(0);
        const lease = await readLease(w.db, MOBILE);
        expect(!lease?.holder || lease.until.getTime() <= Date.now()).toBe(true);
        w.server.assertNoDuplicate('keep');
    });
});

describe('enrol/no-second-holder (keep)', () => {
    test('already in the promote pool: enrolment refuses before any connect', async () => {
        const key = makeSession('enrol-cross');
        w.server.addAccount(MOBILE, [key]);
        await seedEligibleUser(key);
        await w.promoteModel.collection.insertOne({ mobile: MOBILE, session: key, status: 'active' } as any);

        await expect(w.buffer.setAsBufferClient(MOBILE, 'c1')).rejects.toThrow(/already enrolled in promoteClients/);

        expect(w.server.log.filter((e) => e.type === 'connect')).toHaveLength(0);
        expect(await w.bufferModel.collection.findOne({ mobile: MOBILE })).toBeNull();
    });
});

// E1 (new in stage 0, not in design 9.4): enrolment connects the users key through connectionManager.getClient before
// any pool doc exists, so the CMS lease is never consulted. A live lease and an open tg-aut socket on that mobile do
// not stop it: two sockets on one key (AUTH_KEY_DUPLICATED). Reach today is low (mains and pool accounts are refused
// earlier), but the connect skips the lease decision. Flips when every CMS connect takes the lease (stage 1, as N1).
pinnedBug('E1', 'enrolment never connects a key held by a live lease', '1', async () => {
    const key = makeSession('enrol-held');
    w.server.addAccount(MOBILE, [key]);
    await seedEligibleUser(key);
    const live = new FakeTelegramClient(key);
    await live.connect();
    await w.db.collection('accountLeases').insertOne({
        _id: MOBILE as any, holder: { kind: 'live', owner: 'live:other:1:x', app: 'tg-aut' },
        until: new Date(Date.now() + 120_000), renewedAt: new Date(), fence: 1,
    });
    const err = await w.buffer.setAsBufferClient(MOBILE, 'c1').then(() => null, (e: Error) => e);
    // Setup proof: the attempt reached Telegram and the holder's lease was not replaced.
    expect((await readLease(w.db, MOBILE))?.holder?.kind).toBe('live');
    must(w.server.violations.length === 0, 'E1', 'enrolment opened a second socket on a key held by a live lease (AUTH_KEY_DUPLICATED)');
    must(live.connected, 'E1', 'the live holder lost its socket');
    // Review 2026-11-30 #6: the fix must refuse on the lease (no error, or a /held/ refusal), not fail some other way.
    must(!err || /held/.test(err.message), 'E1-setup', `enrolment failed for another reason: ${err?.message?.slice(0, 200)}`);
}, /\[E1\]/);
