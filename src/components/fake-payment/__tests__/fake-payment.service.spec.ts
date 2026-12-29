/**
 * FakePaymentService (owner 2026-11-02): real Mongo (mongodb-memory-server) + real service; Postgres is a recording
 * fake of AnalyticsPgReader (the SQL functions are tested in tg-platform against a real Postgres 17).
 */
import { BadRequestException, HttpException } from '@nestjs/common';
import mongoose, { Connection, Model } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { UserDataDocument, UserDataSchema } from '../../user-data/schemas/user-data.schema';
import { FakePaymentService } from '../fake-payment.service';

jest.mock('../../../utils', () => ({
    ...jest.requireActual('../../../utils'),
    getBotsServiceInstance: jest.fn(),
}));
import { getBotsServiceInstance } from '../../../utils';

const mockedGetBots = getBotsServiceInstance as jest.MockedFunction<typeof getBotsServiceInstance>;

const row = (chatId: string, profile: string, over: Record<string, unknown> = {}): any => ({
    chatId, profile, totalCount: 5, picCount: 0, lastMsgTimeStamp: Date.now(), limitTime: 0,
    paidCount: 0, prfCount: 0, canReply: 1, payAmount: 0, highestPayAmount: 0, cheatCount: 0, callTime: 0,
    ...over,
});

class FakePg {
    calls: { sql: string; params: unknown[] }[] = [];
    fail: { kind: 'query'; message: string; code?: string } | null = null;
    async query(sql: string, params: unknown[] = [], onError?: (e: any) => void) {
        this.calls.push({ sql, params });
        if (this.fail) { onError?.(this.fail); return undefined; }
        if (sql.includes('fake_payment_mark')) return [{ marked_now: 3, payments: 3, amount_marked: '350', payer_days: 2, payer_days_skipped: 0 }];
        if (sql.includes('fake_payment_unmark')) return [{ unmarked_now: 3, amount_restored: '350', payer_days: 2 }];
        if (sql.includes('payment_event_owner')) return [{ payments: 3, amount: '350', fake_payments: 0, owner_amount: '350' }];
        if (sql.includes('count(DISTINCT client_id)')) return [{ rows: 4, fake: 4, clients: 2, personas: 2, mobiles: 2 }];
        return [];
    }
}

describe('FakePaymentService', () => {
    let mongod: MongoMemoryServer;
    let connection: Connection;
    let model: Model<UserDataDocument>;
    let pg: FakePg;
    let service: FakePaymentService;
    let sent: any[];

    beforeAll(async () => {
        mongod = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
        connection = await mongoose.createConnection(mongod.getUri(), { dbName: 'fake-payment' }).asPromise();
        model = connection.model<UserDataDocument>('UserDataFakePayment', UserDataSchema);
        await model.init();
    }, 120_000);
    beforeEach(async () => {
        await model.deleteMany({});
        pg = new FakePg();
        service = new FakePaymentService(model as any, pg as any);
        sent = [];
        mockedGetBots.mockReturnValue({ sendMessageByCategory: async (c: string, m: any) => { sent.push({ c, m }); return true; } } as any);
        await model.create([
            row('1118622422', 'ramya', { clientId: 'ramya1', payAmount: 150, highestPayAmount: 150, canReply: 1, cheatCount: 2 }),
            row('1118622422', 'shruthi', { clientId: 'shruthi2', payAmount: 0, canReply: 1, cheatCount: 0 }),
            row('999000111', 'ramya', { payAmount: 50 }),
        ]);
    });
    afterAll(async () => { await connection.dropDatabase(); await connection.close(); await mongod.stop(); });

    const raw = (chatId: string, profile: string) => model.collection.findOne({ chatId, profile }) as Promise<any>;

    it('mark: every persona row of the chat gets fakePaymentAt/By, prev values saved, payAmount 0, canReply 0; cheatCount untouched; other chats untouched', async () => {
        const res = await service.mark('1118622422', { by: 'ops-sai', reason: 'edited receipt' });
        expect(res.mongo).toEqual({ rows: 2, newlyMarked: 2 });
        expect(res.postgres).toEqual({ markedNow: 3, payments: 3, amountMarked: 350, payerDays: 2, payerDaysSkipped: 0 });
        const r = await raw('1118622422', 'ramya');
        expect(r.fakePaymentAt).toBeInstanceOf(Date);
        expect(r.fakePaymentBy).toBe('ops-sai');
        expect(r.fakePaymentReason).toBe('edited receipt');
        expect(r.fakePaymentPrev).toEqual({ payAmount: 150, canReply: 1 });
        expect([r.payAmount, r.canReply, r.cheatCount]).toEqual([0, 0, 2]);
        const s = await raw('1118622422', 'shruthi');
        expect([s.payAmount, s.canReply, s.cheatCount]).toEqual([0, 0, 0]);
        expect(s.fakePaymentAt).toBeInstanceOf(Date);
        const other = await raw('999000111', 'ramya');
        expect(other.fakePaymentAt).toBeUndefined();
        expect(other.payAmount).toBe(50);
        const call = pg.calls.find((c) => c.sql.includes('fake_payment_mark'))!;
        expect(call.params).toEqual(['1118622422']);
        expect(sent).toHaveLength(1);
        expect(sent[0].c).toBe('ACCOUNT_NOTIFICATIONS');
    });

    it('mark is chat-wide (owner 2026-11-19): every client and persona row of the chat, one fake_payment_mark(chat) call with only the chat id, one [fake-mark] coverage line', async () => {
        const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
        await service.mark('1118622422', { by: 'ops', reason: 'edited receipt' });
        await flush();
        const marked = await model.collection.find({ chatId: '1118622422' }).toArray() as any[];
        expect(marked.map((r) => [r.clientId, r.fakePaymentAt != null]).sort()).toEqual([['ramya1', true], ['shruthi2', true]]);
        expect((await raw('999000111', 'ramya')).fakePaymentAt).toBeUndefined();
        const markCalls = pg.calls.filter((c) => c.sql.includes('fake_payment_mark'));
        expect(markCalls.map((c) => c.params)).toEqual([['1118622422']]);
        const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[fake-mark]'));
        expect(lines).toEqual(['[fake-mark] chat ****2422 mongo rows 2 clients 2 | pg rows 4 fake 4 clients 2 personas 2 mobiles 2 | payer-days 2 skipped 0']);
        expect(lines[0]).not.toContain('1118622422');
        warn.mockRestore();
    });

    it('a failed coverage read is logged and never fails the mark', async () => {
        const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
        const query = pg.query.bind(pg);
        (pg as any).query = async (sql: string, params: unknown[] = [], onError?: (e: any) => void): Promise<any> => {
            if (sql.includes('count(DISTINCT client_id)')) { onError?.({ kind: 'query', message: 'timeout' }); return undefined; }
            return query(sql, params, onError);
        };
        await expect(service.mark('1118622422', { by: 'ops', reason: 'x' })).resolves.toBeDefined();
        await flush();
        expect(warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[fake-mark]')))
            .toEqual(['[fake-mark] chat ****2422 mongo rows 2 clients 2 | pg coverage unavailable (timeout) | payer-days 2 skipped 0']);
        warn.mockRestore();
    });

    // Re-review 3: the coverage read runs after the response path; every log line of the service masks the chatId.
    const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
    const spyLogs = () => {
        const logger = (service as any).logger;
        const spies = ['log', 'warn', 'error', 'debug', 'verbose'].map((m) => jest.spyOn(logger, m as any).mockImplementation(() => undefined));
        return {
            lines: () => spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(' '))),
            restore: () => spies.forEach((s) => s.mockRestore()),
        };
    };

    it('no log line carries the full chatId: mark, coverage, unmark and not-fake on success', async () => {
        const logs = spyLogs();
        await service.mark('1118622422', { by: 'ops', reason: 'r' });
        await flush();
        await service.unmark('1118622422', { by: 'ops', reason: 'r' });
        await service.mark('1118622422', { by: 'ops', reason: 'r' });
        await flush();
        await service.notFake('1118622422', { by: 'ops', reason: 'r' }).catch(() => undefined);
        const lines = logs.lines();
        logs.restore();
        expect(lines.length).toBeGreaterThanOrEqual(5);
        expect(lines.filter((l) => l.includes('1118622422'))).toEqual([]);
        expect(lines.some((l) => l.startsWith('fake-payment mark ****2422 by ops'))).toBe(true);
        expect(lines.some((l) => l.startsWith('fake-payment unmark ****2422 by ops'))).toBe(true);
    });

    it('no log line carries the full chatId when Postgres fails (mark and unmark)', async () => {
        const logs = spyLogs();
        pg.fail = { kind: 'query', message: 'connection refused' };
        await expect(service.mark('1118622422', { by: 'ops', reason: 'r' })).rejects.toBeInstanceOf(HttpException);
        await expect(service.unmark('1118622422', { by: 'ops', reason: 'r' })).rejects.toBeInstanceOf(HttpException);
        await flush();
        const lines = logs.lines();
        logs.restore();
        expect(lines.some((l) => l.startsWith('fake-payment mark ****2422: Mongo marked 2/2 rows, Postgres failed'))).toBe(true);
        expect(lines.some((l) => l.startsWith('fake-payment unmark ****2422: Mongo unmarked 2 rows, Postgres failed'))).toBe(true);
        expect(lines.filter((l) => l.includes('1118622422'))).toEqual([]);
    });

    it('mark responds and notifies while the coverage read is still pending; the line lands when it finishes', async () => {
        const logs = spyLogs();
        const query = pg.query.bind(pg);
        let release!: () => void;
        const gate = new Promise<void>((r) => { release = r; });
        (pg as any).query = async (sql: string, params: unknown[] = [], onError?: (e: any) => void): Promise<any> => {
            if (sql.includes('count(DISTINCT client_id)')) await gate;
            return query(sql, params, onError);
        };
        const res = await service.mark('1118622422', { by: 'ops', reason: 'r' });
        expect(res.marked).toBe(true);
        expect(sent).toHaveLength(1);
        expect(logs.lines().filter((l) => l.startsWith('[fake-mark]'))).toEqual([]);
        release();
        await flush();
        expect(logs.lines().filter((l) => l.startsWith('[fake-mark]')))
            .toEqual(['[fake-mark] chat ****2422 mongo rows 2 clients 2 | pg rows 4 fake 4 clients 2 personas 2 mobiles 2 | payer-days 2 skipped 0']);
        logs.restore();
    });

    it('mark responds and notifies when the coverage read rejects; the rejection is logged as pg coverage unavailable', async () => {
        const logs = spyLogs();
        const query = pg.query.bind(pg);
        (pg as any).query = async (sql: string, params: unknown[] = [], onError?: (e: any) => void): Promise<any> => {
            if (sql.includes('count(DISTINCT client_id)')) throw new Error('pool exhausted');
            return query(sql, params, onError);
        };
        const res = await service.mark('1118622422', { by: 'ops', reason: 'r' });
        expect(res.marked).toBe(true);
        expect(sent).toHaveLength(1);
        await flush();
        expect(logs.lines().filter((l) => l.startsWith('[fake-mark]')))
            .toEqual(['[fake-mark] chat ****2422 mongo rows 2 clients 2 | pg coverage unavailable (pool exhausted) | payer-days 2 skipped 0']);
        logs.restore();
    });

    it('an error that embeds the full chatId is masked in every log line (mark failure, coverage failure, notice failure)', async () => {
        const logs = spyLogs();
        const idErr = 'insert into payment_event (chat_id)=(1118622422) failed';
        pg.fail = { kind: 'query', message: idErr };
        mockedGetBots.mockReturnValue({ sendMessageByCategory: async () => { throw new Error(`send to 1118622422 failed`); } } as any);
        await expect(service.mark('1118622422', { by: 'ops', reason: 'r' })).rejects.toBeInstanceOf(HttpException);
        pg.fail = null;
        const query = pg.query.bind(pg);
        (pg as any).query = async (sql: string, params: unknown[] = [], onError?: (e: any) => void): Promise<any> => {
            if (sql.includes('count(DISTINCT client_id)')) { onError?.({ kind: 'query', message: idErr }); return undefined; }
            return query(sql, params, onError);
        };
        await service.mark('1118622422', { by: 'ops', reason: 'r' });
        await flush();
        (pg as any).query = async (sql: string, params: unknown[] = [], onError?: (e: any) => void): Promise<any> => {
            if (sql.includes('count(DISTINCT client_id)')) throw new Error(`timeout reading chat 1118622422`);
            return query(sql, params, onError);
        };
        await service.mark('1118622422', { by: 'ops', reason: 'r' });
        await flush();
        const lines = logs.lines();
        logs.restore();
        expect(lines.filter((l) => l.includes('1118622422'))).toEqual([]);
        expect(lines).toEqual(expect.arrayContaining([
            'fake-payment mark ****2422: Mongo marked 2/2 rows, Postgres failed: insert into payment_event (chat_id)=(****2422) failed',
            '[fake-mark] chat ****2422 mongo rows 2 clients 2 | pg coverage unavailable (insert into payment_event (chat_id)=(****2422) failed) | payer-days 2 skipped 0',
            '[fake-mark] chat ****2422 mongo rows 2 clients 2 | pg coverage unavailable (timeout reading chat ****2422) | payer-days 2 skipped 0',
            'fake-payment notice failed: send to ****2422 failed',
        ]));
    });

    it('re-mark is idempotent: the original fakePaymentAt / fakePaymentPrev stay, a hand-released row is blocked again', async () => {
        await service.mark('1118622422', { by: 'a', reason: 'r' });
        const first = await raw('1118622422', 'ramya');
        await model.collection.updateOne({ chatId: '1118622422', profile: 'ramya' }, { $set: { canReply: 1 } });
        const res = await service.mark('1118622422', { by: 'a', reason: 'r2' });
        expect(res.mongo).toEqual({ rows: 2, newlyMarked: 0 });
        const again = await raw('1118622422', 'ramya');
        expect(again.fakePaymentAt).toEqual(first.fakePaymentAt);
        expect(again.fakePaymentBy).toBe('a');
        expect(again.fakePaymentReason).toBe('r');
        expect(again.fakePaymentPrev).toEqual({ payAmount: 150, canReply: 1 });
        expect(again.canReply).toBe(0);
        expect(again.fakePaymentHistory.map((h: any) => [h.action, h.by])).toEqual([['mark', 'a']]);
    });

    // Review 2920: tg-aut lifts a mark whose every row is by system:proof-gate; an operator confirming it must own it.
    it('re-mark by an operator over a proof-gate mark: fakePaymentBy / reason taken over, one mark history entry, fakePaymentAt / fakePaymentPrev kept', async () => {
        await service.mark('1118622422', { by: 'system:proof-gate', reason: 'PHONEPE_PAYMENT_TO_SCREEN' });
        const first = await raw('1118622422', 'ramya');
        const res = await service.mark('1118622422', { by: 'ops-sai', reason: 'confirmed fake' });
        expect(res.mongo).toEqual({ rows: 2, newlyMarked: 0 });
        for (const profile of ['ramya', 'shruthi']) {
            const r = await raw('1118622422', profile);
            expect(r.fakePaymentBy).toBe('ops-sai');
            expect(r.fakePaymentReason).toBe('confirmed fake');
            expect(r.fakePaymentAt).toBeInstanceOf(Date);
            expect([r.payAmount, r.canReply]).toEqual([0, 0]);
            expect(r.fakePaymentHistory.map((h: any) => [h.action, h.by, h.reason])).toEqual([
                ['mark', 'system:proof-gate', 'PHONEPE_PAYMENT_TO_SCREEN'],
                ['mark', 'ops-sai', 'confirmed fake'],
            ]);
        }
        const again = await raw('1118622422', 'ramya');
        expect(again.fakePaymentAt).toEqual(first.fakePaymentAt);
        expect(again.fakePaymentPrev).toEqual({ payAmount: 150, canReply: 1 });
        // The unmark still restores the pre-first-mark values.
        await service.unmark('1118622422', { by: 'ops-sai', reason: 'mistake' });
        const back = await raw('1118622422', 'ramya');
        expect([back.payAmount, back.canReply]).toEqual([150, 1]);
    });

    it('re-mark by the proof gate over an operator mark: the operator keeps it (no takeover, no history entry), row blocked again', async () => {
        await service.mark('1118622422', { by: 'ops-sai', reason: 'edited receipt' });
        await model.collection.updateOne({ chatId: '1118622422', profile: 'ramya' }, { $set: { canReply: 1 } });
        await service.mark('1118622422', { by: 'system:proof-gate', reason: 'SECOND_FAKE' });
        const r = await raw('1118622422', 'ramya');
        expect(r.fakePaymentBy).toBe('ops-sai');
        expect(r.fakePaymentReason).toBe('edited receipt');
        expect(r.canReply).toBe(0);
        expect(r.fakePaymentHistory.map((h: any) => h.by)).toEqual(['ops-sai']);
    });

    it('unmark by the proof gate of an operator mark: 409, nothing written (Mongo or Postgres); its own mark: unmarked', async () => {
        await service.mark('1118622422', { by: 'system:proof-gate', reason: 'X' });
        await service.mark('1118622422', { by: 'ops-sai', reason: 'confirmed' });
        const err = await service.unmark('1118622422', { by: 'system:proof-gate', reason: 'GENUINE_CREDIT_AFTER_BLOCK' }).catch((e) => e);
        expect(err).toBeInstanceOf(HttpException);
        expect((err as HttpException).getStatus()).toBe(409);
        expect((await raw('1118622422', 'ramya')).fakePaymentBy).toBe('ops-sai');
        expect(pg.calls.filter((c) => c.sql.includes('fake_payment_unmark'))).toHaveLength(0);
        // An operator unmark still works.
        await service.unmark('1118622422', { by: 'ops-sai', reason: 'mistake' });
        expect((await raw('1118622422', 'ramya')).fakePaymentAt).toBeUndefined();
        // The proof gate lifts its own mark.
        await service.mark('1118622422', { by: 'system:proof-gate', reason: 'X' });
        const res = await service.unmark('1118622422', { by: 'system:proof-gate', reason: 'GENUINE_CREDIT_AFTER_BLOCK' });
        expect(res.mongo).toEqual({ rowsUnmarked: 2 });
        expect((await raw('1118622422', 'ramya')).fakePaymentAt).toBeUndefined();
    });

    it('Postgres failure after the Mongo half: 502 with what was done; repeating the mark completes it', async () => {
        pg.fail = { kind: 'query', message: 'function fake_payment_mark(text) does not exist', code: '42883' };
        let err: any;
        try { await service.mark('1118622422', { by: 'a', reason: 'r' }); } catch (e) { err = e; }
        expect(err).toBeInstanceOf(HttpException);
        expect(err.getStatus()).toBe(502);
        expect(err.getResponse().postgresError).toContain('42883');
        expect((await raw('1118622422', 'ramya')).fakePaymentAt).toBeInstanceOf(Date);
        expect(sent[0].m.severity).toBe('error');
        pg.fail = null;
        const res = await service.mark('1118622422', { by: 'a', reason: 'r' });
        expect(res.postgres.markedNow).toBe(3);
        expect((await raw('1118622422', 'ramya')).fakePaymentPrev).toEqual({ payAmount: 150, canReply: 1 });
    });

    it('unmark restores payAmount / canReply from fakePaymentPrev and removes the fields; cheatCount untouched', async () => {
        await service.mark('1118622422', { by: 'a', reason: 'r' });
        const res = await service.unmark('1118622422', { by: 'a', reason: 'mistake' });
        expect(res.mongo).toEqual({ rowsUnmarked: 2 });
        expect(res.postgres).toEqual({ unmarkedNow: 3, amountRestored: 350, payerDays: 2 });
        const r = await raw('1118622422', 'ramya');
        expect([r.payAmount, r.canReply, r.cheatCount]).toEqual([150, 1, 2]);
        expect(r).not.toHaveProperty('fakePaymentAt');
        expect(r).not.toHaveProperty('fakePaymentBy');
        expect(r).not.toHaveProperty('fakePaymentReason');
        expect(r).not.toHaveProperty('fakePaymentPrev');
        expect(pg.calls.find((c) => c.sql.includes('fake_payment_unmark'))!.params).toEqual(['1118622422']);
    });

    it('unmark restores only values the mark set and nobody changed since: a hand unblock, a credit while marked and a lowered peak are kept', async () => {
        await model.create(row('1118622422', 'kavya', { clientId: 'kavya1', payAmount: 120, highestPayAmount: 200, canReply: 0 }));
        await service.mark('1118622422', { by: 'a', reason: 'r' });
        // While marked: kavya (blocked before the mark) unblocked by hand; shruthi credited ₹100 (old build / manual
        // CMS credit); ramya's peak lowered to 50 (reset), so her ₹150 balance must not come back above it.
        await model.collection.updateOne({ chatId: '1118622422', profile: 'kavya' }, { $set: { canReply: 1 } });
        await model.collection.updateOne({ chatId: '1118622422', profile: 'shruthi' }, { $set: { payAmount: 100 } });
        await model.collection.updateOne({ chatId: '1118622422', profile: 'ramya' }, { $set: { highestPayAmount: 50 } });
        const res = await service.unmark('1118622422', { by: 'a', reason: 'mistake' });
        expect(res.mongo).toEqual({ rowsUnmarked: 3 });
        const k = await raw('1118622422', 'kavya');
        expect([k.canReply, k.payAmount]).toEqual([1, 120]); // stale prev canReply 0 not written back over the unblock
        const s = await raw('1118622422', 'shruthi');
        expect([s.canReply, s.payAmount]).toEqual([1, 100]); // stale prev payAmount 0 not written back over the credit
        const r = await raw('1118622422', 'ramya');
        expect([r.canReply, r.payAmount]).toEqual([1, 50]); // capped at the current highestPayAmount
        for (const x of [k, s, r]) expect(x).not.toHaveProperty('fakePaymentAt');
    });

    it('a chat with no Mongo rows is still marked in Postgres (rows deleted, the user is still owed nothing)', async () => {
        const res = await service.mark('5550001112', { by: 'a', reason: 'r' });
        expect(res.mongo).toEqual({ rows: 0, newlyMarked: 0 });
        expect(pg.calls.some((c) => c.sql.includes('fake_payment_mark'))).toBe(true);
    });

    it('validates input before writing anything', async () => {
        await expect(service.mark('abc', { by: 'a', reason: 'r' })).rejects.toBeInstanceOf(BadRequestException);
        // by falls back to 'tg-chats' (redesign 2026-11-07); the reason is still required to mark.
        await expect(service.mark('1118622422', { by: '', reason: '  ' })).rejects.toBeInstanceOf(BadRequestException);
        await expect(service.unmark('abc', {})).rejects.toBeInstanceOf(BadRequestException);
        expect(pg.calls).toHaveLength(0);
        expect((await raw('1118622422', 'ramya')).fakePaymentAt).toBeUndefined();
    });

    it('status reports both stores; a Postgres error is reported, not thrown', async () => {
        await service.mark('1118622422', { by: 'a', reason: 'r' });
        const st = await service.status('1118622422');
        expect(st.marked).toBe(true);
        expect(st.mongo).toMatchObject({ rows: 2, markedRows: 2 });
        expect(st.postgres.payments).toEqual({ payments: 3, amount: 350, fakePayments: 0, ownerAmount: 350 });
        pg.fail = { kind: 'query', message: 'down' };
        const st2 = await service.status('1118622422');
        expect(st2.postgres.error).toBe('down');
        expect(st2.marked).toBe(true);
    });

    it('accepts numeric chatId passed as a JS number without failing string validation', async () => {
        const res = await service.mark(1118622422 as unknown as string, { by: 'tg-chats', reason: 'numeric id test' });
        expect(res.chatId).toBe('1118622422');
        expect(res.marked).toBe(true);
    });

    it('supports web_<id> mark, status, and notFake against webChatUsers, with the same Postgres mark/unmark', async () => {
        const webCol = connection.collection('webChatUsers');
        await webCol.insertOne({
            webUserId: 'u-web-99',
            webChatId: 'web_u_web_99',
            clientId: 'arpitha1',
            totalPaid: 50,
            highestPaid: 50,
            callCredits: 1,
            blocked: false,
            fakeAttempts: 1,
        });

        const marked = await service.mark('web_u_web_99', { by: 'tg-chats', reason: 'edited web receipt' });
        expect(marked.marked).toBe(true);
        expect(marked.mongo).toEqual({ rows: 1, newlyMarked: 1 });
        // Web chats call the same Postgres function as Telegram chats (takes effect once payment_event has web rows).
        expect(pg.calls).toEqual([{ sql: 'SELECT * FROM fake_payment_mark($1)', params: ['web_u_web_99'] }]);
        expect(marked.postgres).toEqual({
            markedNow: 3, payments: 3, amountMarked: 350, payerDays: 2, payerDaysSkipped: 0,
            linkedWeb: { proofs: 0, voided: 0, already: 0, noRow: 0, ambiguous: 0, fakeMarked: 0 },
        });

        const st = await service.status('web_u_web_99');
        expect(st.marked).toBe(true);
        expect(st.mongo.markedRows).toBe(1);

        const unblocked = await service.notFake('web_u_web_99', { by: 'tg-chats', reason: 'false positive' });
        expect(unblocked.changed).toBe(true);
        expect(unblocked.rowsUnmuted).toBe(1);
        expect(pg.calls.map((c) => c.sql).filter((q) => q.includes('fake_payment_'))).toEqual([
            'SELECT * FROM fake_payment_mark($1)',
            'SELECT * FROM fake_payment_unmark($1)',
        ]);
        expect(pg.calls[pg.calls.length - 1].params).toEqual(['web_u_web_99']);
        expect((unblocked as any).postgres).toEqual({
            unmarkedNow: 3, amountRestored: 350, payerDays: 2,
            linkedWeb: { proofs: 0, unvoided: 0, notVoided: 0, keptOtherVoid: 0, fakeMarked: 0 },
        });

        const afterDoc = await webCol.findOne({ webChatId: 'web_u_web_99' });
        expect(afterDoc?.blocked).toBe(false);
        expect(afterDoc?.fakeAttempts).toBe(0);
        expect(afterDoc?.auditLog).toHaveLength(2);
    });

    it('identity 2026-12-29: a web fake of a visitor linked to a Telegram chat voids only its web proofs\' rows; the Telegram chat, its userData and its other payments stay untouched', async () => {
        const webCol = connection.collection('webChatUsers');
        const proofCol = connection.collection('paymentProofs');
        await webCol.deleteMany({});
        await proofCol.deleteMany({});
        await webCol.insertOne({ webUserId: 'u-link-7', webChatId: 'web_u_link_7', clientId: 'ramya1', telegramChatId: '1118622422', blocked: false });
        const served = new Date(Date.now() - 3_600_000);
        await proofCol.insertMany([
            // linked web credit: booked under the Telegram chat id
            { proofId: 'ramya1-web_u_link_7-11', chatId: 'web_u_link_7', clientId: 'ramya1', profile: 'ramya', telegramMsgId: 11, creditAmount: 100, servedAt: served, verdict: { outcome: 'credited' }, ledgerChatId: '1118622422' },
            // old web credit: no ledgerChatId, booked under web_<id> (the chat-level mark covers it)
            { proofId: 'ramya1-web_u_link_7-10', chatId: 'web_u_link_7', clientId: 'ramya1', profile: 'ramya', telegramMsgId: 10, creditAmount: 50, servedAt: served, verdict: { outcome: 'credited' } },
            // already uncredited: Uncredit owns it
            { proofId: 'ramya1-web_u_link_7-12', chatId: 'web_u_link_7', clientId: 'ramya1', profile: 'ramya', telegramMsgId: 12, creditAmount: 75, servedAt: served, verdict: { outcome: 'credited' }, ledgerChatId: '1118622422', uncredited: { state: 'done' } },
            // the Telegram user's own proof
            { proofId: 'ramya1-1118622422-5', chatId: '1118622422', clientId: 'ramya1', profile: 'ramya', telegramMsgId: 5, creditAmount: 150, servedAt: served, verdict: { outcome: 'credited' } },
        ]);
        const voidedReasons = new Map<string, string>();
        const query = pg.query.bind(pg);
        (pg as any).query = async (sql: string, params: unknown[] = [], onError?: (e: any) => void): Promise<any> => {
            if (sql.includes('payment_void(')) {
                pg.calls.push({ sql, params });
                voidedReasons.set(String(params[0]), String(params[6]));
                return [{ status: 'voided' }];
            }
            if (sql.includes('SELECT void_reason')) {
                pg.calls.push({ sql, params });
                const r = voidedReasons.get(String(params[1]));
                return r === undefined ? [] : [{ void_reason: r }];
            }
            if (sql.includes('payment_unvoid(')) { pg.calls.push({ sql, params }); return [{ status: 'unvoided' }]; }
            return query(sql, params, onError);
        };
        const before = await model.collection.find({ chatId: '1118622422' }).toArray();

        const marked: any = await service.mark('web_u_link_7', { by: 'tg-chats', reason: 'edited web receipt' });
        expect(marked.postgres.linkedWeb).toEqual({ proofs: 1, voided: 1, already: 0, noRow: 0, ambiguous: 0, fakeMarked: 0 });
        // no chat-wide mark on the Telegram chat id: payment_event_owner would zero all its revenue
        expect(pg.calls.filter((c) => c.sql.includes('fake_payment_mark')).map((c) => c.params)).toEqual([['web_u_link_7']]);
        const voids = pg.calls.filter((c) => c.sql.includes('payment_void('));
        expect(voids.map((c) => c.params.slice(0, 5))).toEqual([['ramya1-web_u_link_7-11', '1118622422', 'ramya1', 'ramya', 100]]);
        expect(String(voids[0].params[6])).toBe('web fake: edited web receipt');
        // Telegram userData rows unchanged (no fakePaymentAt, payAmount, canReply)
        expect(await model.collection.find({ chatId: '1118622422' }).toArray()).toEqual(before);
        expect((await webCol.findOne({ webChatId: 'web_u_link_7' }))?.blocked).toBe(true);

        const unmarked: any = await service.unmark('web_u_link_7', { by: 'tg-chats', reason: 'false positive' });
        expect(unmarked.postgres.linkedWeb).toEqual({ proofs: 1, unvoided: 1, notVoided: 0, keptOtherVoid: 0, fakeMarked: 0 });
        expect(pg.calls.filter((c) => c.sql.includes('payment_unvoid(')).map((c) => c.params)).toEqual([['ramya1-web_u_link_7-11', '1118622422']]);
        expect(pg.calls.filter((c) => c.sql.includes('fake_payment_unmark')).map((c) => c.params)).toEqual([['web_u_link_7']]);
        expect(await model.collection.find({ chatId: '1118622422' }).toArray()).toEqual(before);
    });

    it('identity 2026-12-29: a web unmark never unvoids a linked row voided for another reason', async () => {
        const webCol = connection.collection('webChatUsers');
        const proofCol = connection.collection('paymentProofs');
        await webCol.deleteMany({});
        await proofCol.deleteMany({});
        await webCol.insertOne({ webUserId: 'u-link-8', webChatId: 'web_u_link_8', clientId: 'ramya1', telegramChatId: '1118622422', blocked: true, blockedBy: 'ops' });
        await proofCol.insertOne({ proofId: 'ramya1-web_u_link_8-3', chatId: 'web_u_link_8', clientId: 'ramya1', profile: 'ramya', telegramMsgId: 3, creditAmount: 60, servedAt: new Date(), verdict: { outcome: 'credited' }, ledgerChatId: '1118622422' });
        const query = pg.query.bind(pg);
        (pg as any).query = async (sql: string, params: unknown[] = [], onError?: (e: any) => void): Promise<any> => {
            if (sql.includes('SELECT void_reason')) { pg.calls.push({ sql, params }); return [{ void_reason: 'manual fix' }]; }
            if (sql.includes('payment_unvoid(')) { pg.calls.push({ sql, params }); return [{ status: 'unvoided' }]; }
            return query(sql, params, onError);
        };
        const res: any = await service.unmark('web_u_link_8', { by: 'ops', reason: 'ok' });
        expect(res.postgres.linkedWeb).toEqual({ proofs: 1, unvoided: 0, notVoided: 0, keptOtherVoid: 1, fakeMarked: 0 });
        expect(pg.calls.some((c) => c.sql.includes('payment_unvoid('))).toBe(false);
    });

    it('web_<id>: the proof gate never takes over an operator block, and cannot unblock it (409); an operator re-block takes over', async () => {
        const webCol = connection.collection('webChatUsers');
        await webCol.deleteMany({});
        await webCol.insertOne({ webUserId: 'u-web-55', webChatId: 'web_u_web_55', clientId: 'arpitha1', blocked: false });
        await service.mark('web_u_web_55', { by: 'tg-chats', reason: 'edited' });
        await service.mark('web_u_web_55', { by: 'system:proof-gate', reason: 'SECOND_FAKE' });
        expect((await webCol.findOne({ webChatId: 'web_u_web_55' }))?.blockedBy).toBe('tg-chats');
        const err = await service.unmark('web_u_web_55', { by: 'system:proof-gate', reason: 'GENUINE_CREDIT_AFTER_BLOCK' }).catch((e) => e);
        expect((err as HttpException).getStatus()).toBe(409);
        expect((await webCol.findOne({ webChatId: 'web_u_web_55' }))?.blocked).toBe(true);
        // Proof-gate block, then the operator confirms: the operator owns it.
        await webCol.updateOne({ webChatId: 'web_u_web_55' }, { $set: { blocked: false }, $unset: { blockedBy: '' } });
        await service.mark('web_u_web_55', { by: 'system:proof-gate', reason: 'X' });
        await service.mark('web_u_web_55', { by: 'tg-chats', reason: 'confirmed' });
        expect((await webCol.findOne({ webChatId: 'web_u_web_55' }))?.blockedBy).toBe('tg-chats');
    });

    it('web_<id> mark: Postgres failure after the block = HTTP 502, Mongo block kept, repeat is safe', async () => {
        const webCol = connection.collection('webChatUsers');
        await webCol.deleteMany({});
        await webCol.insertOne({ webUserId: 'u-web-77', webChatId: 'web_u_web_77', clientId: 'arpitha1', totalPaid: 100, blocked: false });
        pg.fail = { kind: 'query', message: 'connection terminated' };
        const err = await service.mark('web_u_web_77', { by: 'tg-chats', reason: 'edited web receipt' }).catch((e) => e);
        expect(err).toBeInstanceOf(HttpException);
        expect((err as HttpException).getStatus()).toBe(502);
        expect((await webCol.findOne({ webChatId: 'web_u_web_77' }))?.blocked).toBe(true);
        pg.fail = null;
        const again = await service.mark('web_u_web_77', { by: 'tg-chats', reason: 'edited web receipt' });
        expect(again.mongo).toEqual({ rows: 1, newlyMarked: 0 });
        expect(again.postgres.markedNow).toBe(3);
    });
});
