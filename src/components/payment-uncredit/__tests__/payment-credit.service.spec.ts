/**
 * Credit by hand (owner 2026-12-26, Pulse "Credit" on a held screenshot): real Mongo (mongodb-memory-server) + real
 * service; Postgres is a recording fake of AnalyticsPgReader. The row shape written here is the one tg-platform's test
 * (tests/unit/apps/tg-aut/payments/proof-gate-hand-credit.test.mjs) feeds to the gate. Clock pinned.
 */
import { ConflictException, HttpException } from '@nestjs/common';
import mongoose, { Connection, Model } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { UserDataSchema } from '../../user-data/schemas/user-data.schema';
import { PaymentProofSchema } from '../../payment-proofs/schemas/payment-proof.schema';
import { classify } from '../../payment-proofs/payment-proofs.classify';
import { PaymentUncreditService } from '../payment-uncredit.service';
import { creditKeyOf, creditRefusal, servedRefsOf } from '../hand-credit.plan';

jest.mock('../../../utils', () => ({
    ...jest.requireActual('../../../utils'),
    getBotsServiceInstance: jest.fn(),
}));
import { getBotsServiceInstance } from '../../../utils';

const mockedGetBots = getBotsServiceInstance as jest.MockedFunction<typeof getBotsServiceInstance>;

const CHAT = '7001234567';
const CLIENT = 'kavya1';
const PROFILE = 'kavya';
const MOBILE = '910000000001';
const MSG = 501;
const PROOF_ID = `${CLIENT}-${CHAT}-${MSG}`;
const NOW = Date.parse('2026-12-26T08:00:00Z');
const SHA = 'a'.repeat(64);
const UTR = '634512789012';

class FakePg {
    calls: { sql: string; params: unknown[] }[] = [];
    enabled = true;
    fake = false;
    failCredit = 0;
    isEnabled() { return this.enabled; }
    async query(sql: string, params: unknown[] = [], onError?: (e: any) => void) {
        this.calls.push({ sql, params });
        if (sql.includes('INSERT INTO payment_event')) {
            if (this.failCredit > 0) { this.failCredit--; onError?.({ kind: 'query', message: 'connection reset', code: 'ECONNRESET' }); return undefined; }
            const already = this.calls.filter((c) => c.sql.includes('INSERT INTO payment_event')).length > 1;
            return [{ status: already ? 'already' : 'inserted', payment_id: already ? null : '9001', day: already ? null : '2026-12-26', daily_client: 1, daily_mobile: 1 }];
        }
        if (sql.includes('payment_void')) return [{ status: 'voided', payment_id: '9001', amount: 300, day: '2026-12-26', payers_taken: true, payers_mobile: MOBILE }];
        if (sql.includes('is_fake) AS fake')) return [{ fake: this.fake }];
        return [];
    }
    inserts() { return this.calls.filter((c) => c.sql.includes('INSERT INTO payment_event')); }
}

const userRow = (over: Record<string, unknown> = {}) => ({
    chatId: CHAT, profile: PROFILE, clientId: CLIENT, totalCount: 9, picCount: 0, lastMsgTimeStamp: NOW, limitTime: 0,
    paidCount: 1, prfCount: 0, canReply: 1, cheatCount: 0, payAmount: 0, highestPayAmount: 0, lifetimePaid: 100,
    lifetimeCredits: 1, fullShow: 0, showsPaidTo: 0, secondShow: false, demoGiven: false, callTime: 0, creditKeys: ['msg:400@0000000000'],
    ...over,
});

/** A screenshot tg-aut held: ₹300, no UTR asked (NO_UTR_VELOCITY), the "Credit it?" case. */
const heldRow = (msg: number, over: Record<string, unknown> = {}) => ({
    chatId: CHAT, profile: PROFILE, clientId: CLIENT, mobile: MOBILE, telegramMsgId: msg, proofId: `${CLIENT}-${CHAT}-${msg}`,
    createdAt: new Date(NOW - 20 * 60_000), amount: 300, imageSha256: SHA, utr: UTR, ocr: { txnId: 'T2412261234567890123456' },
    ask: { kind: 'old_time', state: 'open', reasons: ['NO_UTR_VELOCITY'] },
    verdict: { outcome: 'old_time', reasons: ['NO_UTR_VELOCITY'] },
    ...over,
});

describe('PaymentUncreditService.credit (hand credit)', () => {
    let mongod: MongoMemoryServer;
    let connection: Connection;
    let users: Model<any>;
    let proofs: Model<any>;
    let pg: FakePg;
    let service: PaymentUncreditService;
    let sent: any[];

    beforeAll(async () => {
        mongod = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
        connection = await mongoose.createConnection(mongod.getUri(), { dbName: 'payment-credit' }).asPromise();
        users = connection.model('UserDataCredit', UserDataSchema, 'userData');
        proofs = connection.model('PaymentProofCredit', PaymentProofSchema, 'paymentProofs');
        // The live race-guard indexes (tg-db PaymentProofsRepository.ensureIndexes).
        await proofs.collection.createIndex({ servedSha: 1 }, { name: 'servedSha_unique', unique: true, partialFilterExpression: { servedSha: { $exists: true } } });
        await proofs.collection.createIndex({ servedUtr: 1 }, { name: 'servedUtr_unique', unique: true, partialFilterExpression: { servedUtr: { $exists: true } } });
    }, 120_000);
    beforeEach(async () => {
        await users.collection.deleteMany({});
        await proofs.collection.deleteMany({});
        await connection.collection('stats2').deleteMany({});
        pg = new FakePg();
        service = new PaymentUncreditService(proofs as any, users as any, pg as any, { chatChanged: jest.fn(async () => undefined), proofsChanged: jest.fn(async () => undefined) } as any);
        sent = [];
        mockedGetBots.mockReturnValue({ sendMessageByCategory: async (c: string, m: any) => { sent.push({ c, m }); return true; } } as any);
        await users.collection.insertOne(userRow());
        await proofs.collection.insertOne(heldRow(MSG));
        await connection.collection('stats2').insertOne({ chatId: CHAT, profile: PROFILE, client: CLIENT, payAmount: 0 });
    });
    afterAll(async () => { await connection.dropDatabase(); await connection.close(); await mongod.stop(); });

    const user = () => users.collection.findOne({ chatId: CHAT, profile: PROFILE }) as Promise<any>;
    const proof = (msg = MSG) => proofs.collection.findOne({ telegramMsgId: msg }) as Promise<any>;
    const stats = () => connection.collection('stats2').findOne({ chatId: CHAT }) as Promise<any>;
    const KEY = `msg:${MSG}@6d2c1d0af4`;

    it('writes what a tg-aut screenshot credit leaves: served fields, stats2 marker, payment_event, userData', async () => {
        const res: any = await service.credit(PROOF_ID, { by: 'ops-sai' }, NOW);
        expect(res).toMatchObject({ proofId: PROOF_ID, changed: true, credited: { by: 'ops-sai', amount: 300 }, userData: 'applied', stats2: 'marked' });
        expect(res.postgres).toEqual({ status: 'inserted', paymentId: '9001', day: '2026-12-26', payer: true });

        const p = await proof();
        expect(p.servedAt).toEqual(new Date(NOW));
        expect([p.servedService, p.servedSha, p.servedUtr, p.creditAmount]).toEqual(['other', SHA, UTR, 300]);
        expect(p.servedRefs).toEqual([UTR, 'T2412261234567890123456']);
        expect(p.handCredit).toMatchObject({ state: 'done', by: 'ops-sai', amount: 300, key: KEY, userData: { status: 'applied' } });
        expect(p.verdict.outcome).toBe('old_time'); // tg-aut's record is left as it was
        expect(classify(p).outcome).toBe('credited');
        expect(classify(p).credited).toBe(true);

        const ins = pg.inserts();
        expect(ins).toHaveLength(1);
        expect(ins[0].params).toEqual([CHAT, CLIENT, PROFILE, 300, MOBILE, PROOF_ID, new Date(NOW).toISOString(), 1]);
        expect(ins[0].sql).toContain("'screenshot'");

        const s = await stats();
        expect([s.dailyPaidCountedAt, s.dailyRevenueCounted, s.payAmount]).toEqual(['2026-12-26', 300, 300]);
        const u = await user();
        expect([u.payAmount, u.highestPayAmount, u.lifetimePaid, u.lifetimeCredits, u.lastPaidAt, u.firstPaidAt]).toEqual([300, 300, 400, 2, NOW, NOW]);
        expect(u.creditKeys).toEqual(['msg:400@0000000000', KEY]);
        expect([u.canReply, u.demoGiven, u.callTime]).toEqual([1, false, 0]); // money only: no service fields
        expect(sent.map((x) => x.m.title)).toEqual(['Payment credited by hand (₹300)']);
    });

    it('a double tap credits once', async () => {
        const [a, b] = await Promise.allSettled([service.credit(PROOF_ID, {}, NOW), service.credit(PROOF_ID, {}, NOW)]);
        const ok = [a, b].filter((r) => r.status === 'fulfilled').map((r) => (r as PromiseFulfilledResult<any>).value);
        expect(ok.filter((r) => r.changed === true)).toHaveLength(1);
        for (const r of [a, b]) if (r.status === 'rejected') expect((r.reason as ConflictException).getResponse()).toMatchObject({ code: 'credit_in_progress' });
        const again = await service.credit(PROOF_ID, {}, NOW + 1000);
        expect(again.changed).toBe(false);
        expect(pg.inserts()).toHaveLength(1);
        expect((await user()).lifetimePaid).toBe(400);
    });

    it('the bot credited it first: refused, nothing written', async () => {
        await proofs.collection.updateOne({ telegramMsgId: MSG }, { $set: { servedAt: new Date(NOW - 60_000), creditAmount: 300, verdict: { outcome: 'credited' } } });
        await expect(service.credit(PROOF_ID, {}, NOW)).rejects.toMatchObject({ response: { code: 'already_credited' } });
        expect(pg.inserts()).toHaveLength(0);
        expect((await user()).lifetimePaid).toBe(100);
    });

    it('another screenshot with the same file was credited: the unique index refuses, nothing written', async () => {
        await proofs.collection.insertOne(heldRow(499, { utr: undefined, servedAt: new Date(NOW - 3_600_000), servedSha: SHA, creditAmount: 300, verdict: { outcome: 'credited' } }));
        await expect(service.credit(PROOF_ID, {}, NOW)).rejects.toMatchObject({ response: { code: 'already_credited' } });
        expect((await proof()).servedAt).toBeUndefined();
        expect(pg.inserts()).toHaveLength(0);
    });

    it.each([
        ['blocked', async () => users.collection.updateOne({ chatId: CHAT }, { $set: { canReply: 0 } })],
        ['fake_marked', async () => users.collection.updateOne({ chatId: CHAT }, { $set: { fakePaymentAt: new Date(NOW) } })],
        ['fake_marked', async () => { pg.fake = true; }],
        ['amount_missing', async () => proofs.collection.updateOne({ telegramMsgId: MSG }, { $unset: { amount: '' } })],
        ['over_limit', async () => proofs.collection.updateOne({ telegramMsgId: MSG }, { $set: { amount: 1000 } })],
        ['fake_verdict', async () => proofs.collection.updateOne({ telegramMsgId: MSG }, { $set: { verdict: { outcome: 'fraud_ask', reasons: ['FAKE_TEXT'] } } })],
        ['fake_verdict', async () => proofs.collection.updateOne({ telegramMsgId: MSG }, { $set: { verdict: { outcome: 'old_time', reasons: ['EDITED_PICTURE'] } } })],
        ['not_held', async () => proofs.collection.updateOne({ telegramMsgId: MSG }, { $set: { verdict: { outcome: 'repeat', reasons: ['REPEAT_file'] } } })],
    ])('refused %s: nothing written', async (code, setup) => {
        await setup();
        await expect(service.credit(PROOF_ID, {}, NOW)).rejects.toMatchObject({ response: { code } });
        expect((await proof()).servedAt).toBeUndefined();
        expect(pg.inserts()).toHaveLength(0);
        expect((await user()).lifetimePaid).toBe(100);
    });

    describe('refused only because our payee id was missing from the list (UPI_NOT_OURS)', () => {
        const OURS = 'paytm-10000001@paytm';
        const wrongPayee = (over: Record<string, unknown> = {}, verdict: Record<string, unknown> = {}) => proofs.collection.updateOne({ telegramMsgId: MSG }, { $set: {
            payeeUpiId: OURS, ask: { kind: 'fraud', state: 'resolved', reasons: ['UPI_NOT_OURS'] },
            verdict: { outcome: 'fraud_ask', reasons: ['UPI_NOT_OURS'], fakeSignals: [], ...verdict }, ...over,
        } });
        const list = (id: string) => connection.collection('upi-ids').insertOne({ paytmX: id, updatedAt: new Date(NOW) } as any);
        afterEach(async () => { await connection.collection('upi-ids').deleteMany({}); });

        it('credits it once the id is in the list', async () => {
            await wrongPayee();
            await list(OURS);
            const res: any = await service.credit(PROOF_ID, {}, NOW);
            expect(res).toMatchObject({ changed: true, credited: { amount: 300 }, userData: 'applied' });
            expect(pg.inserts()).toHaveLength(1);
            expect((await user()).payAmount).toBe(300);
        });

        it.each<[string, Record<string, unknown>, Record<string, unknown>, string]>([
            ['the id is still not in the list', {}, {}, 'paytm-99999999@paytm'],
            ['the id only shares its start with ours', { payeeUpiId: 'paytm-100000012@paytm' }, {}, OURS],
            ['no payee id was read', { payeeUpiId: '' }, {}, OURS],
            ['another fake reason stands', {}, { reasons: ['UPI_NOT_OURS', 'EDITED_PICTURE'] }, OURS],
            ['a persona payee', {}, { reasons: ['UPI_NOT_OURS', 'PERSONA_PAYEE'] }, OURS],
            ['the image model saw a fake sign', {}, { fakeSignals: ['edited amount'] }, OURS],
            ['the bot blocked it as fake', {}, { outcome: 'fake_blocked' }, OURS],
        ])('still refuses when %s', async (_n, over, verdict, id) => {
            await wrongPayee(over, verdict);
            await list(id);
            const e = await service.credit(PROOF_ID, {}, NOW).catch((x) => x);
            expect(e.getResponse()).toMatchObject({ code: 'fake_verdict' });
            expect(pg.inserts()).toHaveLength(0);
            expect((await proof()).servedAt).toBeUndefined();
        });

        it('₹1,000 and over stays refused', async () => {
            await wrongPayee({ amount: 1000 });
            await list(OURS);
            const e = await service.credit(PROOF_ID, {}, NOW).catch((x) => x);
            expect(e.getResponse()).toMatchObject({ code: 'over_limit' });
        });
    });

    describe('confirmGenuine: the owner overrules the bot', () => {
        const verdict = (outcome: string, reasons: string[], over: Record<string, unknown> = {}) => proofs.collection.updateOne(
            { telegramMsgId: MSG }, { $set: { verdict: { outcome, reasons }, ask: { kind: 'fraud', state: 'resolved', reasons }, ...over } });

        it.each(['fraud_ask', 'fake_blocked'])('credits a %s receipt once and keeps the override in the journal', async (outcome) => {
            await verdict(outcome, ['PERSONA_PAYEE', 'UPI_NOT_OURS']);
            const refused = await service.credit(PROOF_ID, {}, NOW).catch((x) => x);
            expect(refused.getResponse()).toMatchObject({ code: 'fake_verdict' });
            const truthy = await service.credit(PROOF_ID, { confirmGenuine: 'true' }, NOW).catch((x) => x);
            expect(truthy.getResponse()).toMatchObject({ code: 'fake_verdict' });
            expect(await service.credit(PROOF_ID, { by: 'owner', confirmGenuine: true }, NOW)).toMatchObject({ changed: true, credited: { amount: 300 } });
            expect((await proof()).handCredit).toMatchObject({ state: 'done', confirmGenuine: true });
            expect(await service.credit(PROOF_ID, { confirmGenuine: true }, NOW)).toMatchObject({ changed: false });
            expect(pg.inserts()).toHaveLength(1);
        });

        it.each<[string, string, Record<string, unknown>]>([
            ['over_limit', 'fraud_ask', { amount: 1000 }],
            ['amount_missing', 'fraud_ask', { amount: 0 }],
            ['fake_verdict', 'cross_client', {}],
            ['not_held', 'not_ours', {}],
        ])('still refuses %s (%s)', async (code, outcome, over) => {
            await verdict(outcome, [], over);
            const e = await service.credit(PROOF_ID, { confirmGenuine: true }, NOW).catch((x) => x);
            expect(e.getResponse()).toMatchObject({ code });
            expect(pg.inserts()).toHaveLength(0);
        });
    });

    it('a failed step answers 502 and the next Credit finishes it without booking twice', async () => {
        pg.failCredit = 1;
        const err = await service.credit(PROOF_ID, {}, NOW).catch((e) => e);
        expect(err).toBeInstanceOf(HttpException);
        expect(err.getResponse()).toMatchObject({ code: 'step_failed', failedAt: 'postgres' });
        expect((await proof()).handCredit).toMatchObject({ state: 'failed', stats2: { payer: true } });
        await connection.collection('stats2').updateOne({ chatId: CHAT }, { $set: { dailyRevenueCounted: 300 } });
        const res = await service.credit(PROOF_ID, {}, NOW + 10_000);
        expect(res.changed).toBe(true);
        expect(pg.inserts()).toHaveLength(2); // the failed call + the finishing one
        expect(pg.inserts()[1].params[7]).toBe(1); // payer decided once, from the first pre-image
        expect((await user()).lifetimePaid).toBe(400);
        expect((await proof()).handCredit.state).toBe('done');
    });

    it('Uncredit still works on a hand-credited row and takes the credit back', async () => {
        await service.credit(PROOF_ID, {}, NOW);
        const res = await service.uncredit(PROOF_ID, { reason: 'other', note: 'bank shows nothing' }, NOW + 60_000);
        expect(res.changed).toBe(true);
        const voidCall = pg.calls.find((c) => c.sql.includes('payment_void'))!;
        // payment_void finds the row tg-aut-style: same proof, amount and ts (= servedAt).
        expect(voidCall.params.slice(0, 6)).toEqual([PROOF_ID, CHAT, CLIENT, PROFILE, 300, new Date(NOW).toISOString()]);
        const u = await user();
        // Uncredit's own rule: an older payment (lifetimePaid 100) keeps the demo band (DEMO_BALANCE 50).
        expect([u.payAmount, u.highestPayAmount, u.lifetimePaid, u.lifetimeCredits]).toEqual([0, 50, 100, 1]);
        const p = await proof();
        expect(p.uncredited.state).toBe('done');
        expect(p.servedAt).toEqual(new Date(NOW)); // stays served: tg-aut never credits this screenshot again
    });
});

describe('hand-credit.plan', () => {
    it('credit key = tg-aut screenshotCreditKey (sha256 of "<clientId>|<mobile>")', () => {
        expect(creditKeyOf(MSG, { clientId: CLIENT, mobile: MOBILE })).toBe(`msg:${MSG}@6d2c1d0af4`);
        expect(creditKeyOf(7, {})).toBe('msg:7');
    });
    it('served refs = tg-db servedRefsOf', () => {
        expect(servedRefsOf({ utr: '6345 1278 9012', txnId: null })).toEqual([UTR]);
        expect(servedRefsOf({ utr: '000000000000' })).toEqual([]);
        expect(servedRefsOf({ utr: 'T2412261234567890123456', txnId: 't2412261234567890123456' })).toEqual(['T2412261234567890123456']);
    });
    it('refusals on the screenshot alone', () => {
        expect(creditRefusal({ amount: 300, verdict: { outcome: 'old_time', reasons: ['TIME_UNCONFIRMED'] } })).toBeNull();
        expect(creditRefusal({ amount: 14.5, verdict: { outcome: 'old_time', reasons: [] } })?.code).toBe('amount_too_small');
        expect(creditRefusal({ amount: 999.9, verdict: { outcome: 'old_time', reasons: [] } })).toBeNull();
        expect(creditRefusal({ amount: 300, verdict: { outcome: 'model_blocked', reasons: [] } })?.code).toBe('fake_verdict');
        expect(creditRefusal({ amount: 300, verdict: { outcome: 'not_ours', reasons: ['NOT_PAID_TO_US'] } })?.code).toBe('not_held');
    });
});
