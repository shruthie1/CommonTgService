import { promises as fsp, statSync, writeFileSync, existsSync, readdirSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { gzipSync } from 'zlib';
import * as mongoose from 'mongoose';
import sift from 'sift';
import {
    UserDataRetentionService,
    removableRowFilter,
    rowKeepReason,
    formatRetentionSummary,
    RETENTION_NIGHTLY_CAP,
    RETENTION_IDLE_MS,
} from '../user-data.retention';
import { readArchive, writeVerifiedArchive, encodeArchive } from '../user-data.archive';

const { ObjectId, Int32, Double, Long, Decimal128, EJSON } = mongoose.mongo.BSON;

// Pinned clock: every test passes NOW explicitly; nothing reads today's date.
const NOW = Date.UTC(2026, 11, 25, 0, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const IDLE = NOW - 40 * DAY;
const ACTIVE = NOW - 1 * DAY;

/** Mongo's numeric $type aliases are not known to sift: map them to its 'number'. */
function toSift(q: any): any {
    if (Array.isArray(q)) return q.map(toSift);
    if (q && typeof q === 'object' && !(q instanceof RegExp) && !(q instanceof Date) && !q._bsontype) {
        const out: any = {};
        for (const [k, v] of Object.entries(q)) {
            out[k] = k === '$type' && Array.isArray(v) ? 'number' : toSift(v);
        }
        return out;
    }
    return q;
}
const matches = (filter: any, doc: any) => sift(toSift(filter))(doc);

type Hook = (filter: any, opts: any) => void;

class FakeCollection {
    docs: any[] = [];
    failFind?: Error;
    afterFind?: Hook;
    beforeBulk?: () => void;
    bulkCalls = 0;
    constructor(docs: any[] = []) { this.docs = docs; }
    find(filter: any, opts: any = {}) {
        if (this.failFind) throw this.failFind;
        let pool = this.docs;
        const inChat = filter?.chatId?.$in;
        const inId = filter?._id?.$in;
        if (Array.isArray(inChat)) { const s = new Set(inChat); pool = pool.filter((d) => s.has(d.chatId)); }
        if (Array.isArray(inId)) { const s = new Set(inId.map(String)); pool = pool.filter((d) => s.has(String(d._id))); }
        const test = sift(toSift(filter));
        const found = pool.filter((d) => test(d)).map((d) => ({ ...d }));
        this.afterFind?.(filter, opts);
        return {
            toArray: async () => found,
            close: async () => undefined,
            async *[Symbol.asyncIterator]() { for (const d of found) yield d; },
        };
    }
    async bulkWrite(ops: any[]) {
        this.bulkCalls++;
        this.beforeBulk?.();
        let deletedCount = 0;
        for (const op of ops) {
            const f = op.deleteOne.filter;
            const id = String(f.$and[1]._id);
            const idx = this.docs.findIndex((d) => String(d._id) === id);
            if (idx >= 0 && matches(f, this.docs[idx])) { this.docs.splice(idx, 1); deletedCount++; }
        }
        return { deletedCount };
    }
}

function row(chatId: any, profile: any, extra: Record<string, unknown> = {}): any {
    return {
        _id: new ObjectId(), chatId, profile, lastMsgTimeStamp: IDLE, canReply: 1, payAmount: 0, paidCount: 0,
        highestPayAmount: 0, demoGiven: false, secondShow: false, fullShow: 0, callTime: 0, videos: [], limitTime: 0,
        picCount: 3, username: '', updatedAt: new Date(IDLE), ...extra,
    };
}

interface World {
    svc: UserDataRetentionService;
    users: FakeCollection;
    stores: Record<string, FakeCollection>;
    pg: { query: jest.Mock };
    dir: string;
}

async function world(rows: any[], opts: { pgRows?: { chat_id: string }[]; pgDown?: boolean; pgEmpty?: boolean; missing?: string[] } = {}): Promise<World> {
    const users = new FakeCollection(rows);
    const stores: Record<string, FakeCollection> = {
        paymentProofs: new FakeCollection(), transactions: new FakeCollection(),
        paymentProofLedger: new FakeCollection(), events: new FakeCollection(),
    };
    const pg = {
        query: jest.fn(async (_sql: string, params: any[], onError?: (e: any) => void) => {
            if (opts.pgDown) { onError?.({ kind: 'query', message: 'connect ECONNREFUSED', code: 'ECONNREFUSED' }); return undefined; }
            if (/EXISTS/.test(_sql)) return [{ has_rows: !opts.pgEmpty }];
            const ids = new Set(params[0]);
            return (opts.pgRows ?? []).filter((r) => ids.has(r.chat_id));
        }),
    };
    const present = ['userData', ...Object.keys(stores)].filter((n) => !(opts.missing ?? []).includes(n));
    const model = {
        collection: users,
        db: {
            collection: (n: string) => stores[n],
            db: { listCollections: () => ({ toArray: async () => present.map((name) => ({ name })) }) },
        },
    };
    const svc = new UserDataRetentionService(model as any, pg as any);
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'udr-'));
    svc.archiveDir = path.join(dir, 'archive');
    svc.space = { freeBytes: async () => 50 * 1024 * 1024 * 1024 };
    (svc as any).pause = jest.fn().mockResolvedValue(undefined);
    (svc as any).logger = { log: jest.fn(), error: jest.fn(), warn: jest.fn() };
    return { svc, users, stores, pg, dir };
}

const archiveFiles = (w: World) => (existsSync(w.svc.archiveDir) ? readdirSync(w.svc.archiveDir) : []);

describe('userData retention: row rule (filter and JS agree)', () => {
    const markers: [string, Record<string, unknown>, string][] = [
        ['payAmount', { payAmount: 50 }, 'paid'],
        ['payAmount as string', { payAmount: '50' }, 'paid'],
        ['negative payAmount', { payAmount: -5 }, 'paid'],
        ['highestPayAmount', { highestPayAmount: 10 }, 'paid'],
        ['lifetimePaid', { lifetimePaid: 100 }, 'paid'],
        ['lifetimeCredits', { lifetimeCredits: 1 }, 'paid'],
        ['cyclePaid', { cyclePaid: 50 }, 'paid'],
        ['paidCount', { paidCount: 1 }, 'paid'],
        ['firstPaidAt', { firstPaidAt: IDLE }, 'paid'],
        ['lastPaidAt', { lastPaidAt: new Date(IDLE) }, 'paid'],
        ['creditKeys', { creditKeys: ['k1'] }, 'paid'],
        ['showsPaidTo', { showsPaidTo: 2 }, 'owed'],
        ['fullShow', { fullShow: 1 }, 'service'],
        ['callTime', { callTime: IDLE }, 'service'],
        ['demoCompletions', { demoCompletions: 1 }, 'service'],
        ['showCompletions', { showCompletions: 1 }, 'service'],
        ['cycleVideoBase', { cycleVideoBase: 2 }, 'service'],
        ['videos', { videos: ['v1'] }, 'service'],
        ['callProgress', { callProgress: { v1: { positionSec: 3 } } }, 'service'],
        ['secondShow', { secondShow: true }, 'service'],
        ['demoGiven', { demoGiven: true }, 'service'],
        ['blocked', { canReply: 0 }, 'blocked'],
        ['canReply missing', { canReply: undefined }, 'blocked'],
        ['limitTime future', { limitTime: NOW + 3_600_000 }, 'limited'],
        ['fakePaymentAt', { fakePaymentAt: new Date(IDLE) }, 'fake'],
        ['fakePaymentHistory', { fakePaymentHistory: [{ action: 'unmark' }] }, 'fake'],
        ['fakePaymentPrev', { fakePaymentPrev: { payAmount: 0 } }, 'fake'],
        ['fakePaymentProofIds', { fakePaymentProofIds: ['p1'] }, 'fake'],
        ['graceFlag', { graceFlag: true }, 'grace'],
        ['active', { lastMsgTimeStamp: ACTIVE }, 'active'],
        ['ts as string', { lastMsgTimeStamp: String(IDLE) }, 'odd_type'],
        ['ts null', { lastMsgTimeStamp: null }, 'odd_type'],
        ['ts 0', { lastMsgTimeStamp: 0 }, 'odd_type'],
        ['ts negative', { lastMsgTimeStamp: -1 }, 'odd_type'],
        ['ts NaN', { lastMsgTimeStamp: NaN }, 'odd_type'],
        ['ts Decimal128', { lastMsgTimeStamp: Decimal128.fromString(String(IDLE)) }, 'odd_type'],
        ['chatId number', { chatId: 12345678 }, 'odd_type'],
        ['chatId missing', { chatId: undefined }, 'odd_type'],
        ['profile missing', { profile: undefined }, 'odd_type'],
        ['profile empty', { profile: '' }, 'odd_type'],
    ];

    it('a plain idle never-paid row is removable by both', () => {
        const r = row('1000001', 'p1');
        expect(rowKeepReason(r, NOW)).toBeNull();
        expect(matches(removableRowFilter(NOW), r)).toBe(true);
    });

    it('null / 0 / empty markers and a past limitTime stay removable', () => {
        const r = row('1000001', 'p1', { payAmount: null, firstPaidAt: null, creditKeys: [], callProgress: {}, limitTime: NOW - 1, graceFlag: false, fakePaymentAt: null });
        expect(rowKeepReason(r, NOW)).toBeNull();
        expect(matches(removableRowFilter(NOW), r)).toBe(true);
    });

    it.each(markers)('keeps %s', (_name, extra, reason) => {
        const r = row('1000001', 'p1');
        for (const [k, v] of Object.entries(extra)) { if (v === undefined) delete r[k]; else r[k] = v; }
        expect(rowKeepReason(r, NOW)).toBe(reason);
        if (reason !== 'odd_type' || !('lastMsgTimeStamp' in extra) || typeof extra.lastMsgTimeStamp !== 'object') {
            // Decimal128 is excluded in Mongo by $type ['double','int','long'], which sift cannot model.
            expect(matches(removableRowFilter(NOW), r)).toBe(false);
        }
    });

    it('reads BSON number wrappers as numbers', () => {
        const r = row('1000001', 'p1', { lastMsgTimeStamp: new Double(IDLE), payAmount: new Int32(0), paidCount: Long.fromNumber(0) });
        expect(rowKeepReason(r, NOW)).toBeNull();
        expect(rowKeepReason({ ...r, payAmount: new Int32(5) }, NOW)).toBe('paid');
    });
});

describe('UserDataRetentionService.run', () => {
    it('archives then deletes an idle never-paid person on every persona; file is 0600 and restores', async () => {
        const a = row('2000001', 'p1');
        const b = row('2000001', 'p2');
        const w = await world([a, b]);
        const s = await w.svc.run(NOW);
        expect(s.deleted).toBe(2);
        expect(s.archived).toBe(2);
        expect(w.users.docs).toHaveLength(0);
        const files = archiveFiles(w);
        expect(files).toEqual([s.file]);
        const full = path.join(w.svc.archiveDir, files[0]);
        expect(statSync(full).mode & 0o777).toBe(0o600);
        const back = await readArchive(full);
        expect(back.sha256).toBe(s.sha256);
        expect(back.docs.map((d) => String(d._id)).sort()).toEqual([String(a._id), String(b._id)].sort());
        expect(String(back.docs[0]._id)).toMatch(/^[0-9a-f]{24}$/);
        expect((back.docs[0]._id as any)._bsontype).toBe('ObjectId');
    });

    it.each([
        ['paid', { payAmount: 100 }],
        ['paidCount', { paidCount: 2 }],
        ['blocked', { canReply: 0 }],
        ['fake', { fakePaymentAt: new Date(IDLE) }],
        ['shown a video', { videos: ['v1'] }],
        ['limited', { limitTime: NOW + 60_000 }],
    ])('another idle persona %s keeps the whole person', async (_n, extra) => {
        const idle = row('3000001', 'p1');
        const other = row('3000001', 'p2', extra);
        const w = await world([idle, other]);
        const s = await w.svc.run(NOW);
        expect(s.deleted).toBe(0);
        expect(w.users.docs).toHaveLength(2);
        expect(archiveFiles(w)).toHaveLength(0);
    });

    it.each([
        ['paid', { payAmount: 100 }],
        ['paidCount', { paidCount: 1 }],
        ['blocked', { canReply: 0 }],
        ['fake', { fakePaymentAt: new Date(IDLE) }],
        ['grace', { graceFlag: true }],
    ])('a person %s on the ACTIVE persona keeps the idle row too', async (_n, extra) => {
        const idle = row('3100001', 'p1');
        const active = row('3100001', 'p2', { lastMsgTimeStamp: ACTIVE, ...extra });
        const w = await world([idle, active]);
        const s = await w.svc.run(NOW);
        expect(s.deleted).toBe(0);
        expect(w.users.docs).toHaveLength(2);
    });

    it('idle is per row: the idle row goes, the active persona row is never deleted or changed', async () => {
        const idle = row('3200001', 'p1');
        const active = row('3200001', 'p2', { lastMsgTimeStamp: ACTIVE, picCount: 7, username: 'u' });
        const before = EJSON.stringify(active, { relaxed: false });
        const w = await world([idle, active]);
        const s = await w.svc.run(NOW);
        expect(s.deleted).toBe(1);
        expect(s.archived).toBe(1);
        expect(s.rowsKept).toBe(1);
        expect(w.users.docs).toHaveLength(1);
        expect(EJSON.stringify(w.users.docs[0], { relaxed: false })).toBe(before);
        const back = await readArchive(path.join(w.svc.archiveDir, s.file!));
        expect(back.docs.map((d) => String(d._id))).toEqual([String(idle._id)]);
    });

    it('an odd-typed lastMsgTimeStamp on another persona keeps only that row', async () => {
        const idle = row('3300001', 'p1');
        const odd = row('3300001', 'p2', { lastMsgTimeStamp: 'x' });
        const w = await world([idle, odd]);
        const s = await w.svc.run(NOW);
        expect(s.deleted).toBe(1);
        expect(w.users.docs).toEqual([odd]);
    });

    it('a person with no idle row at all is untouched', async () => {
        const w = await world([row('3400001', 'p1', { lastMsgTimeStamp: ACTIVE })]);
        const s = await w.svc.run(NOW);
        expect(s.scanned).toBe(0);
        expect(w.users.bulkCalls).toBe(0);
        expect(w.users.docs).toHaveLength(1);
    });

    it('keeps people with payment records in other stores', async () => {
        const rows = ['4000001', '4000002', '4000003', '4000004', '4000005', '4000006', '4000007'].map((c) => row(c, 'p1'));
        const w = await world(rows, { pgRows: [{ chat_id: '4000005' }] });
        w.stores.paymentProofs.docs.push({ chatId: '4000001', servedAt: new Date(IDLE) });
        w.stores.transactions.docs.push({ chatId: '4000002', transactionId: 'T1' });
        w.stores.paymentProofLedger.docs.push({ chatId: '4000003', proofId: 'x' });
        w.stores.events.docs.push(
            { chatId: '4000004', clientId: 'shruthi1::owed' },
            { chatId: '4000007', clientId: 'shruthi1' }, // ordinary event: does not keep
        );
        const s = await w.svc.run(NOW);
        expect(s.kept).toMatchObject({ payment_proof: 1, transaction: 1, proof_ledger: 1, owed_event: 1, payment_event: 1 });
        expect(w.users.docs.map((d) => d.chatId).sort()).toEqual(['4000001', '4000002', '4000003', '4000004', '4000005']);
        expect(s.deleted).toBe(2);
    });

    it.each([
        ['served', { servedAt: new Date(IDLE) }],
        ['credited but not served', { verdict: { outcome: 'credited' } }],
        ['creditAmount only', { creditAmount: 50 }],
        ['judged not ours', { verdict: { outcome: 'not_ours' } }],
        ['no verdict at all', {}],
    ])('any paymentProofs row keeps the person: %s', async (_n, proof) => {
        const w = await world([row('4100001', 'p1'), row('4100001', 'p2')]);
        w.stores.paymentProofs.docs.push({ chatId: '4100001', ...proof });
        const s = await w.svc.run(NOW);
        expect(s.kept).toEqual({ payment_proof: 1 });
        expect(s.deleted).toBe(0);
        expect(w.users.docs).toHaveLength(2);
    });

    it.each(['transactions', 'paymentProofs', 'paymentProofLedger'])('a missing %s collection stops the run before any archive or delete', async (name) => {
        const w = await world([row('4200001', 'p1')], { missing: [name] });
        await expect(w.svc.run(NOW)).rejects.toThrow(`backstop collection missing: ${name}`);
        expect(w.users.docs).toHaveLength(1);
        expect(w.users.bulkCalls).toBe(0);
        expect(archiveFiles(w)).toHaveLength(0);
    });

    it('an empty payment_event stops the run before any archive or delete', async () => {
        const w = await world([row('4300001', 'p1')], { pgEmpty: true });
        await expect(w.svc.run(NOW)).rejects.toThrow('payment_event is empty');
        expect(w.users.docs).toHaveLength(1);
        expect(w.users.bulkCalls).toBe(0);
        expect(archiveFiles(w)).toHaveLength(0);
    });

    it('a missing or empty events queue does not stop the run', async () => {
        const w = await world([row('4400001', 'p1')], { missing: ['events'] });
        const s = await w.svc.run(NOW);
        expect(s.deleted).toBe(1);
    });

    it('never deletes rows with a missing or odd-typed chatId, profile or lastMsgTimeStamp', async () => {
        const odd = [
            row(12345678, 'p1'), row(undefined, 'p1'), row('5000003', undefined), row('5000004', 7),
            row('5000005', 'p1', { lastMsgTimeStamp: String(IDLE) }), row('5000006', 'p1', { lastMsgTimeStamp: null }),
            row('5000007', 'p1', { lastMsgTimeStamp: 0 }),
        ];
        for (const r of odd) { if (r.chatId === undefined) delete r.chatId; if (r.profile === undefined) delete r.profile; }
        const w = await world(odd);
        const s = await w.svc.run(NOW);
        expect(s.deleted).toBe(0);
        expect(w.users.docs).toHaveLength(odd.length);
    });

    it('Postgres down: throws and deletes nothing, writes no archive', async () => {
        const w = await world([row('6000001', 'p1')], { pgDown: true });
        await expect(w.svc.run(NOW)).rejects.toThrow(/payment_event unreadable \(query ECONNREFUSED\)/);
        expect(w.users.docs).toHaveLength(1);
        expect(w.users.bulkCalls).toBe(0);
        expect(archiveFiles(w)).toHaveLength(0);
        expect((w.svc as any).logger.error).toHaveBeenCalledWith(expect.stringContaining('error=payment_event unreadable'));
    });

    it('a Mongo store that cannot be read: throws and deletes nothing', async () => {
        const w = await world([row('6100001', 'p1')]);
        w.stores.transactions.failFind = new Error('read throttled');
        await expect(w.svc.run(NOW)).rejects.toThrow('read throttled');
        expect(w.users.docs).toHaveLength(1);
        expect(w.users.bulkCalls).toBe(0);
    });

    it('archive write failure deletes nothing', async () => {
        const w = await world([row('7000001', 'p1')]);
        writeFileSync(path.join(w.dir, 'blocker'), 'x');
        w.svc.archiveDir = path.join(w.dir, 'blocker', 'sub'); // mkdir under a file fails
        await expect(w.svc.run(NOW)).rejects.toThrow();
        expect(w.users.docs).toHaveLength(1);
        expect(w.users.bulkCalls).toBe(0);
    });

    it('too little free disk deletes nothing', async () => {
        const w = await world([row('7100001', 'p1')]);
        w.svc.space = { freeBytes: async () => 100 * 1024 * 1024 };
        await expect(w.svc.run(NOW)).rejects.toThrow(/archive refused/);
        expect(w.users.docs).toHaveLength(1);
        expect(w.users.bulkCalls).toBe(0);
    });

    it('archive verification mismatch deletes nothing', async () => {
        const w = await world([row('7200001', 'p1')]);
        const spy = jest.spyOn(fsp, 'readFile').mockResolvedValueOnce(gzipSync(encodeArchive([{ _id: 'other' }])) as any);
        try {
            await expect(w.svc.run(NOW)).rejects.toThrow(/archive verify failed/);
        } finally {
            spy.mockRestore();
        }
        expect(w.users.docs).toHaveLength(1);
        expect(w.users.bulkCalls).toBe(0);
    });

    it('archive content changed on disk (same ids) fails the checksum and deletes nothing', async () => {
        const r = row('7300001', 'p1');
        const w = await world([r]);
        const spy = jest.spyOn(fsp, 'readFile').mockResolvedValueOnce(gzipSync(encodeArchive([{ ...r, username: 'tampered' }])) as any);
        try {
            await expect(w.svc.run(NOW)).rejects.toThrow(/checksum mismatch/);
        } finally {
            spy.mockRestore();
        }
        expect(w.users.docs).toHaveLength(1);
        expect(w.users.bulkCalls).toBe(0);
    });

    it('an operator block between the batch recheck and the delete keeps that row (row predicate, same lastMsgTimeStamp)', async () => {
        const a = row('8050001', 'p1', { updatedAt: undefined });
        delete a.updatedAt;
        const w = await world([a]);
        w.users.beforeBulk = () => { w.users.docs[0].canReply = 0; };
        const s = await w.svc.run(NOW);
        expect(s.deleted).toBe(0);
        expect(s.raceKept).toBe(1);
        expect(w.users.docs).toHaveLength(1);
    });

    it('a still-idle write between archive and delete (new lastMsgTimeStamp) keeps the row: exact archived value', async () => {
        const a = row('8060001', 'p1');
        delete a.updatedAt;
        const w = await world([a]);
        w.users.beforeBulk = () => { w.users.docs[0].lastMsgTimeStamp = NOW - 35 * DAY; w.users.docs[0].username = 'new'; };
        const s = await w.svc.run(NOW);
        expect(s.deleted).toBe(0);
        expect(w.users.docs[0].username).toBe('new');
    });

    it('a row whose updatedAt alone changed after the re-read is kept (delete predicate)', async () => {
        const a = row('8070001', 'p1');
        const w = await world([a]);
        w.users.beforeBulk = () => { w.users.docs[0].updatedAt = new Date(IDLE + 1); };
        const s = await w.svc.run(NOW);
        expect(s.deleted).toBe(0);
        expect(s.raceKept).toBe(1);
        expect(w.users.docs).toHaveLength(1);
    });

    it('a tg-aut style write after the archive (no updatedAt, same lastMsgTimeStamp) is kept (full-row compare)', async () => {
        const a = row('8080001', 'p1');
        delete a.updatedAt;
        const w = await world([a]);
        let done = false;
        w.users.afterFind = (_f, opts) => {
            if (opts?.promoteValues === false && !done) { done = true; w.users.docs[0].accessHash = '987654321'; }
        };
        const s = await w.svc.run(NOW);
        expect(s.archived).toBe(1);
        expect(s.deleted).toBe(0);
        expect(s.raceKept).toBe(1);
        expect(w.users.docs[0].accessHash).toBe('987654321');
    });

    it('a write to the row between archive and delete keeps that row (delete predicate)', async () => {
        const a = row('8000001', 'p1');
        const b = row('8000002', 'p1');
        const w = await world([a, b]);
        w.users.beforeBulk = () => {
            const live = w.users.docs.find((d) => d.chatId === '8000001');
            live.lastMsgTimeStamp = NOW - 1000; // the person wrote in
        };
        const s = await w.svc.run(NOW);
        expect(s.archived).toBe(2);
        expect(s.deleted).toBe(1);
        expect(s.raceKept).toBe(1);
        expect(w.users.docs.map((d) => d.chatId)).toEqual(['8000001']);
    });

    it('another persona paid between archive and the batch recheck keeps the whole person', async () => {
        const a = row('8100001', 'p1');
        const b = row('8100001', 'p2');
        const w = await world([a, b]);
        w.users.afterFind = (_f, opts) => {
            if (opts?.promoteValues === false) w.users.docs.find((d) => d.profile === 'p2').payAmount = 50;
        };
        const s = await w.svc.run(NOW);
        expect(s.archived).toBe(2);
        expect(s.deleted).toBe(0);
        expect(s.raceKept).toBe(2);
        expect(w.users.docs).toHaveLength(2);
    });

    it('a new active persona row created after the archive is untouched; the idle row still goes', async () => {
        const a = row('8200001', 'p1');
        const w = await world([a]);
        const fresh = row('8200001', 'p9', { lastMsgTimeStamp: NOW - 5 });
        w.users.afterFind = (_f, opts) => {
            if (opts?.promoteValues === false && !w.users.docs.includes(fresh)) w.users.docs.push(fresh);
        };
        const s = await w.svc.run(NOW);
        expect(s.deleted).toBe(1);
        expect(w.users.docs).toEqual([fresh]);
    });

    it('a new BLOCKED persona row created after the archive keeps the person', async () => {
        const a = row('8300001', 'p1');
        const w = await world([a]);
        const fresh = row('8300001', 'p9', { lastMsgTimeStamp: NOW - 5, canReply: 0 });
        w.users.afterFind = (_f, opts) => {
            if (opts?.promoteValues === false && !w.users.docs.includes(fresh)) w.users.docs.push(fresh);
        };
        const s = await w.svc.run(NOW);
        expect(s.deleted).toBe(0);
        expect(s.raceKept).toBe(1);
        expect(w.users.docs).toHaveLength(2);
    });

    it('stops at the nightly cap of 10,000 rows, in paused batches', async () => {
        const rows = Array.from({ length: RETENTION_NIGHTLY_CAP + 5 }, (_, i) => row(String(9_000_000 + i), 'p1'));
        const w = await world(rows);
        const s = await w.svc.run(NOW);
        expect(s.deleted).toBe(RETENTION_NIGHTLY_CAP);
        expect(s.archived).toBe(RETENTION_NIGHTLY_CAP);
        expect(s.capReached).toBe(true);
        expect(w.users.docs).toHaveLength(5);
        expect(w.users.bulkCalls).toBe(50);
        // 49 between choose chunks (50 x 200 chats) + 9 between the 10 parts of 1,000 rows + per part 1 between its
        // 2 archive reads (500 rows) and 4 between its 5 delete batches.
        expect((w.svc as any).pause).toHaveBeenCalledTimes(49 + 9 + 10 * (1 + 4));
    }, 60_000);

    it('archives and deletes in parts of at most 1,000 rows: each part is deleted before the next is read (memory bound)', async () => {
        // 2026-12-26: one 10,000-row archive (all full rows + their copies held at once) pushed ums over its pm2 limit.
        const rows = Array.from({ length: 2_500 }, (_, i) => row(String(9_100_000 + i), 'p1'));
        const w = await world(rows);
        const events: string[] = [];
        const log = (w.svc as any).logger.log as jest.Mock;
        log.mockImplementation((m: string) => { if (/archive_open/.test(m)) events.push('archive'); });
        w.users.beforeBulk = () => { if (events[events.length - 1] !== 'delete') events.push('delete'); };
        const s = await w.svc.run(NOW);
        expect(s.deleted).toBe(2_500);
        expect(s.archived).toBe(2_500);
        const files = archiveFiles(w).sort();
        expect(files).toHaveLength(3);
        expect((s as any).files).toBe(3);
        const counts = await Promise.all(files.map(async (f) => (await readArchive(path.join(w.svc.archiveDir, f))).docs.length));
        expect(Math.max(...counts)).toBeLessThanOrEqual(1_000);
        expect(counts.reduce((a, b) => a + b, 0)).toBe(2_500);
        expect(s.file).toBe(files[0]);
        // archive writes and deletes alternate per part: never every row archived (held) before the first delete
        expect(events.join(',')).toBe('archive,delete,archive,delete,archive,delete');
        const opens = (w.svc as any).logger.log.mock.calls.map(([m]: [string]) => m).filter((m: string) => /archive_open/.test(m));
        expect(opens).toHaveLength(3);
        for (const m of opens) expect(m).toMatch(/ sha256=[0-9a-f]{16}$/);
    }, 60_000);

    it('the restore script restores every part file; each checksum matches its archive_open line', async () => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const restore = require('../../../../scripts/restore-userdata-archive.cjs');
        const rows = Array.from({ length: 2_100 }, (_, i) => row(String(9_200_000 + i), 'p1'));
        const w = await world(rows.map((r) => ({ ...r })));
        await w.svc.run(NOW);
        expect(w.users.docs).toHaveLength(0);
        const opens = ((w.svc as any).logger.log.mock.calls as [string][]).map(([m]) => m).filter((m) => /archive_open/.test(m));
        expect(opens).toHaveLength(3);
        const col = {
            docs: [] as any[],
            async findOne(f: any) { return this.docs.find((d) => (f._id ? String(d._id) === String(f._id) : d.chatId === f.chatId && d.profile === f.profile)) ?? null; },
            async insertOne(d: any) { this.docs.push(d); },
        };
        for (const line of opens) {
            const [, file, sha] = /file=(\S+) sha256=([0-9a-f]{16})$/.exec(line)!;
            const { docs, sha256 } = restore.readArchive(path.join(w.svc.archiveDir, file), mongoose.mongo);
            expect(sha256.slice(0, 16)).toBe(sha);
            expect(await restore.restoreRows(col, docs, { apply: true })).toMatchObject({ inserted: docs.length, failed: 0 });
        }
        expect(col.docs.map((d) => String(d._id)).sort()).toEqual(rows.map((r) => String(r._id)).sort());
        // a second pass over the same files inserts nothing (rows already present)
        const again = restore.readArchive(path.join(w.svc.archiveDir, /file=(\S+) /.exec(opens[0])![1]), mongoose.mongo);
        expect(await restore.restoreRows(col, again.docs, { apply: true })).toMatchObject({ inserted: 0, present: again.docs.length });
    }, 60_000);

    it('one summary line without chat ids', async () => {
        const w = await world([row('9912345678', 'p1'), row('9912345679', 'p1', { payAmount: 50 })]);
        await w.svc.run(NOW);
        const lines = (w.svc as any).logger.log.mock.calls.map(([m]: [string]) => m);
        expect(lines).toHaveLength(2);
        expect(lines[0]).toMatch(/^userdata-retention kind=archive_open file=userData-\S+\.ejson\.gz sha256=[0-9a-f]{16}$/);
        expect(lines[1]).toMatch(/^userdata-retention kind=summary scanned=1 chats=1 archived=1 deleted=1 /);
        expect(lines.join(' ')).not.toMatch(/99123456/);
    });

    it('idle window is 30 days', () => {
        expect(RETENTION_IDLE_MS).toBe(30 * DAY);
        expect(formatRetentionSummary({ scanned: 0, chats: 0, kept: {}, archived: 0, deleted: 0, raceKept: 0, rowsKept: 0, capReached: false, file: null, files: 0, sha256: null, archiveBytes: 0, ms: 0 }))
            .toContain('file=-');
    });
});

describe('userData archive', () => {
    it('round trip keeps BSON types exactly', async () => {
        const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'uda-'));
        const docs = [{
            _id: new ObjectId(), chatId: '1234', i32: new Int32(5), dbl: new Double(5), dblFrac: new Double(2.5),
            lng: Long.fromString('9007199254740993'), dec: Decimal128.fromString('1.10'), at: new Date(IDLE), nil: null,
            arr: [new Int32(1), 'v', { nested: new Double(1) }], obj: { a: { b: new Int32(0) } },
        }];
        const res = await writeVerifiedArchive(dir, docs, NOW, 0, { freeBytes: async () => 1e12 });
        const back = await readArchive(res.file);
        expect(back.docs).toHaveLength(1);
        expect(EJSON.stringify(back.docs[0], { relaxed: false })).toBe(EJSON.stringify(docs[0], { relaxed: false }));
        const d: any = back.docs[0];
        expect([d.i32._bsontype, d.dbl._bsontype, d.lng._bsontype, d.dec._bsontype, d._id._bsontype]).toEqual(['Int32', 'Double', 'Long', 'Decimal128', 'ObjectId']);
        expect(d.at).toBeInstanceOf(Date);
        expect(statSync(res.file).mode & 0o777).toBe(0o600);
        // never overwritten: a second write with the same name is refused
        await expect(writeVerifiedArchive(dir, docs, NOW, 0, { freeBytes: async () => 1e12 })).rejects.toThrow(/EEXIST/);
    });
});
