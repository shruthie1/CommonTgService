/**
 * tg-chats Unblock = not-fake (owner 2026-12-30): lifts every block of the chat in our DB, then unblocks the user in
 * Telegram on every client of every persona row. Real Mongo (mongodb-memory-server) for userData, paymentProofs and
 * clients; Postgres is a recording fake; tg-aut HTTP is a stub.
 */
import mongoose, { Connection, Model, Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { UserDataDocument, UserDataSchema } from '../../user-data/schemas/user-data.schema';
import { PaymentProofSchema } from '../../payment-proofs/schemas/payment-proof.schema';
import { PaymentProofsService } from '../../payment-proofs/payment-proofs.service';
import { FakePaymentService, SYSTEM_MARK_BY } from '../fake-payment.service';
import { unblockOnClients } from '../telegram-unblock';

jest.mock('../../../utils', () => ({ ...jest.requireActual('../../../utils'), getBotsServiceInstance: jest.fn(() => null) }));

const CHAT = '1278752109';
const row = (profile: string, over: Record<string, unknown> = {}): any => ({
    chatId: CHAT, profile, totalCount: 5, picCount: 0, lastMsgTimeStamp: Date.now(), limitTime: 0, paidCount: 0, prfCount: 0,
    canReply: 1, payAmount: 0, highestPayAmount: 0, cheatCount: 0, callTime: 0, ...over,
});

class FakePg {
    async query(sql: string) {
        if (sql.includes('fake_payment_mark')) return [{ marked_now: 1, payments: 1, amount_marked: 350, payer_days: 1, payer_days_skipped: 0 }];
        if (sql.includes('fake_payment_unmark')) return [{ unmarked_now: 1, amount_restored: 350, payer_days: 1 }];
        return [];
    }
}

describe('FakePaymentService: Unblock everywhere (DB + Telegram)', () => {
    let mongod: MongoMemoryServer;
    let connection: Connection;
    let userData: Model<UserDataDocument>;
    let proofs: Model<any>;
    let service: FakePaymentService;
    let urls: string[];

    beforeAll(async () => {
        mongod = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
        connection = await mongoose.createConnection(mongod.getUri(), { dbName: 'fake-payment-unblock' }).asPromise();
        userData = connection.model<UserDataDocument>('UserDataUnblock', UserDataSchema, 'userData');
        proofs = connection.model('PaymentProofUnblock', PaymentProofSchema, 'paymentProofs');
        await userData.init();
    }, 120_000);
    afterAll(async () => { await connection.dropDatabase(); await connection.close(); await mongod.stop(); });
    beforeEach(async () => {
        await userData.deleteMany({});
        await proofs.collection.deleteMany({});
        await connection.collection('clients').deleteMany({});
        await connection.collection('webChatUsers').deleteMany({});
        service = new FakePaymentService(userData as any, new FakePg() as any, new PaymentProofsService(proofs as any, userData as any));
        urls = [];
        service.telegramGet = async (url) => { urls.push(url); return { status: 200, data: { success: true } }; };
    });

    const raw = (profile: string) => userData.collection.findOne({ chatId: CHAT, profile }) as Promise<any>;
    const fraudAsk = (profile: string, n: number) => ({
        _id: new Types.ObjectId(), chatId: CHAT, profile, clientId: `${profile}1`, telegramMsgId: n, proofId: `${profile}1-${CHAT}-${n}`,
        createdAt: new Date(), ask: { kind: 'fraud', state: 'open', reasons: ['PERSONA_PAYEE'], openedAt: new Date(), blockedAt: new Date() },
    });

    it('a proof-gate mark on top of a fraud block: one not-fake unmutes every persona row and closes the open fraud ask', async () => {
        // The fraud block muted two persona rows first; then the gate's mark saved canReply 0 as their pre-mark value.
        await userData.create([
            row('kavya', { canReply: 0, limitTime: Date.now() + 3600_000, payAmount: 350, highestPayAmount: 350 }),
            row('ramya', { canReply: 0 }),
            row('nidhi', { canReply: 1 }),
        ]);
        await proofs.collection.insertOne(fraudAsk('kavya', 7));
        await service.mark(CHAT, { by: SYSTEM_MARK_BY, reason: 'PERSONA_PAYEE' });

        const res = await service.notFake(CHAT, { by: 'tg-chats', reason: 'not fake from tg-chats' });

        expect(res).toMatchObject({ source: 'operator_mark', changed: true, rowsUnmutedAfterUnmark: 2, asksClosed: [`kavya1-${CHAT}-7`] });
        for (const p of ['kavya', 'ramya', 'nidhi']) expect((await raw(p)).canReply).toBe(1);
        expect((await raw('kavya')).limitTime).toBe(0);
        expect((await raw('kavya')).payAmount).toBe(350);
        expect((await proofs.collection.findOne({ telegramMsgId: 7 }))!.ask.state).toBe('resolved');
        expect((await raw('kavya')).fakePaymentHistory.map((h: any) => h.action)).toEqual(['mark', 'unmark', 'unmute']);
    });

    it('unblocks in Telegram on every client of every persona; a failed client is named and the DB unblock stands', async () => {
        await userData.create([row('kavya', { canReply: 0 }), row('ramya', { canReply: 0 })]);
        await connection.collection('clients').insertMany([
            { clientId: 'kavya1', dbcoll: 'kavya', repl: 'https://kavya1.example/' },
            { clientId: 'kavya2', dbcoll: 'Kavya', repl: 'https://kavya2.example' },
            { clientId: 'ramya1', dbcoll: 'ramya', repl: 'https://ramya1.example' },
            { clientId: 'kavyasri1', dbcoll: 'kavyasri', repl: 'https://kavyasri1.example' },
        ]);
        service.telegramGet = async (url) => {
            urls.push(url);
            if (url.includes('kavya2')) throw new Error('connect ECONNREFUSED');
            if (url.includes('ramya1')) return { status: 500, data: { success: false } };
            return { status: 200, data: { success: true } };
        };

        const res = await service.notFake(CHAT, {});

        expect(res).toMatchObject({ source: 'unknown', rowsUnmuted: 2 });
        expect(res.telegram).toMatchObject({ ok: ['kavya1'], failed: ['kavya2', 'ramya1'] });
        expect(res.telegram.clients).toEqual([
            { clientId: 'kavya1', ok: true },
            { clientId: 'kavya2', ok: false, error: 'unreachable' },
            { clientId: 'ramya1', ok: false, error: 'tg-aut answered 500' },
        ]);
        expect(urls.sort()).toEqual([
            `https://kavya1.example/unblockuser/${CHAT}`, `https://kavya2.example/unblockuser/${CHAT}`, `https://ramya1.example/unblockuser/${CHAT}`,
        ]);
        expect((await raw('kavya')).canReply).toBe(1);
        expect((await raw('ramya')).canReply).toBe(1);

        // Retry only the failed clients: no DB write, only those calls.
        urls = [];
        service.telegramGet = async (url) => { urls.push(url); return { status: 200, data: { success: true } }; };
        const retry = await service.telegramUnblock(CHAT, ['kavya2', 'ramya1']);
        expect(retry).toMatchObject({ ok: ['kavya2', 'ramya1'], failed: [] });
        expect(urls).toHaveLength(2);
    });

    it('nothing to lift in the DB still runs the Telegram unblock (the user may be blocked only in Telegram)', async () => {
        await userData.create([row('kavya', { canReply: 1 })]);
        await connection.collection('clients').insertOne({ clientId: 'kavya1', dbcoll: 'kavya', repl: 'https://kavya1.example' });
        const res = await service.notFake(CHAT, {});
        expect(res).toMatchObject({ source: 'none', changed: false, telegram: { ok: ['kavya1'], failed: [] } });
    });

    it('web chats: DB unmark only, no Telegram step', async () => {
        await connection.collection('webChatUsers').insertOne({ webChatId: 'web_abc', blocked: true, blockedBy: 'tg-chats' });
        const res = await service.notFake('web_abc', {});
        expect(res).toMatchObject({ source: 'operator_mark', telegram: { skipped: 'web_chat', clients: [] } });
        expect(urls).toHaveLength(0);
    });

    it('a client that never answers is cut at the time limit', async () => {
        const started = Date.now();
        const res = await unblockOnClients(CHAT, [{ clientId: 'slow1', repl: 'https://slow1.example' }, { clientId: 'none1' }], () => new Promise(() => undefined), 50);
        expect(Date.now() - started).toBeLessThan(2000);
        expect(res.clients).toEqual([
            { clientId: 'slow1', ok: false, error: 'timed out' },
            { clientId: 'none1', ok: false, error: 'no tg-aut address' },
        ]);
    });
});
