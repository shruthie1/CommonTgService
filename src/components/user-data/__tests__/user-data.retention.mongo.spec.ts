/**
 * Real MongoDB (mongodb-memory-server on a random 127.0.0.1 port, never 27017): the retention run's real filters and
 * deletes, then the restore script (scripts/restore-userdata-archive.cjs) against the same database.
 */
import { execFileSync } from 'child_process';
import { promises as fsp, copyFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { UserDataSchema } from '../schemas/user-data.schema';
import { UserDataRetentionService } from '../user-data.retention';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const restore = require('../../../../scripts/restore-userdata-archive.cjs');
const SCRIPT = path.resolve(__dirname, '../../../../scripts/restore-userdata-archive.cjs');
const REPO = path.resolve(__dirname, '../../../..');

const { ObjectId, Int32, Double, Long, EJSON } = mongoose.mongo.BSON;
const NOW = Date.UTC(2026, 11, 25, 0, 0, 0);
const DAY = 86_400_000;
const IDLE = NOW - 40 * DAY;

function row(chatId: string, profile: string, extra: Record<string, unknown> = {}) {
    return {
        _id: new ObjectId(), chatId, profile, picCount: new Int32(2), lastMsgTimeStamp: new Double(IDLE), limitTime: new Int32(0),
        paidCount: new Int32(0), canReply: new Int32(1), payAmount: new Int32(0), username: 'u', paidReply: true,
        demoGiven: false, secondShow: false, fullShow: new Int32(0), callTime: new Int32(0), videos: [],
        attributionUpdatedAt: Long.fromNumber(IDLE), createdAt: new Date(IDLE - DAY), ...extra,
    };
}

const canon = (d: unknown) => EJSON.stringify(d, { relaxed: false });

describe('userData retention + restore (real Mongo)', () => {
    jest.setTimeout(120_000);
    let mongod: MongoMemoryServer;
    let conn: mongoose.Connection;
    let col: any;
    let tmp: string;

    beforeAll(async () => {
        mongod = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
        expect(new URL(mongod.getUri()).port).not.toBe('27017');
        conn = await mongoose.createConnection(mongod.getUri(), { dbName: 'tgclients' }).asPromise();
        const model = conn.model('UserData', UserDataSchema, 'userData');
        await model.createIndexes();
        col = conn.db!.collection('userData');
        for (const name of ['transactions', 'paymentProofs', 'paymentProofLedger']) await conn.db!.createCollection(name);
        tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'udr-mongo-'));
    });

    afterAll(async () => {
        await conn?.close();
        await mongod?.stop();
    });

    it('archives, deletes, restores with types; a newer row is not overwritten; a second restore adds nothing', async () => {
        const a1 = row('5100001', 'p1');
        const a2 = row('5100001', 'p2', { lastMsgTimeStamp: new Int32(Math.floor(IDLE / 1e6)) });
        const paid = row('5100002', 'p1', { payAmount: new Int32(50) });
        const cIdle = row('5100003', 'p1');
        const cActive = row('5100003', 'p2', { lastMsgTimeStamp: new Double(NOW - DAY) });
        await col.insertMany([a1, a2, paid, cIdle, cActive]);
        const before = new Map((await col.find({}, { promoteValues: false }).toArray()).map((d: any) => [String(d._id), canon(d)]));

        const model = conn.model('UserData');
        const pg = { query: jest.fn(async (sql: string) => (/EXISTS/.test(sql) ? [{ has_rows: true }] : [])) };
        const svc = new UserDataRetentionService(model as any, pg as any);
        svc.archiveDir = path.join(tmp, 'archive');
        svc.space = { freeBytes: async () => 1e12 };
        (svc as any).pause = jest.fn().mockResolvedValue(undefined);
        (svc as any).logger = { log: jest.fn(), error: jest.fn() };

        const s = await svc.run(NOW);
        expect(s).toMatchObject({ archived: 3, deleted: 3, raceKept: 0 });
        expect((await col.find({}).toArray()).map((d: any) => String(d._id)).sort())
            .toEqual([String(paid._id), String(cActive._id)].sort());
        // the active row is untouched
        expect(canon(await col.findOne({ _id: cActive._id }, { promoteValues: false }))).toBe(before.get(String(cActive._id)));

        const file = path.join(svc.archiveDir, s.file!);
        const { docs, sha256 } = restore.readArchive(file);
        expect(sha256).toBe(s.sha256);
        expect(docs).toHaveLength(3);

        // the person came back on p1 meanwhile: a newer row for 5100001/p1
        const newer = row('5100001', 'p1', { lastMsgTimeStamp: new Double(NOW - 60_000), username: 'newer' });
        await col.insertOne(newer);

        expect(await restore.restoreRows(col, docs)).toMatchObject({ toInsert: 2, present: 0, cameBack: 1, inserted: 0 });
        expect(await col.countDocuments({})).toBe(3); // dry run wrote nothing

        expect(await restore.restoreRows(col, docs, { apply: true })).toMatchObject({ toInsert: 2, inserted: 2, failed: 0, cameBack: 1 });
        for (const d of [a2, cIdle]) {
            expect(canon(await col.findOne({ _id: d._id }, { promoteValues: false }))).toBe(before.get(String(d._id)));
        }
        const restored: any = await col.findOne({ _id: a2._id }, { promoteValues: false });
        expect([restored.lastMsgTimeStamp._bsontype, restored.picCount._bsontype, restored.attributionUpdatedAt._bsontype]).toEqual(['Int32', 'Int32', 'Long']);
        expect((await col.findOne({ _id: cIdle._id }, { promoteValues: false })).lastMsgTimeStamp._bsontype).toBe('Double');
        expect(await col.findOne({ _id: a1._id })).toBeNull();
        expect((await col.findOne({ _id: newer._id })).username).toBe('newer');

        expect(await restore.restoreRows(col, docs, { apply: true })).toMatchObject({ toInsert: 0, inserted: 0, present: 2, cameBack: 1 });
        expect(await col.countDocuments({})).toBe(5);
    });

    it('the CLI finds its driver from the current directory (script copied elsewhere) and refuses a localhost URI', async () => {
        const away = await fsp.mkdtemp(path.join(os.tmpdir(), 'udr-script-'));
        const copy = path.join(away, 'restore-userdata-archive.cjs');
        copyFileSync(SCRIPT, copy);
        const dir = path.join(tmp, 'archive');
        const [file] = await fsp.readdir(dir);
        const run = (env: Record<string, string>) => {
            try {
                return { out: execFileSync(process.execPath, [copy, path.join(dir, file)], { cwd: REPO, env: { PATH: process.env.PATH!, ...env }, encoding: 'utf8', stdio: 'pipe' }), code: 0 };
            } catch (e: any) {
                return { out: `${e.stdout}${e.stderr}`, code: e.status };
            }
        };
        const noUri = run({});
        expect(noUri.out).toMatch(/archive rows=3 sha256=[0-9a-f]{16} selected=3/);
        expect(noUri.out).toContain('set MONGO_URI in the env');
        expect(noUri.code).toBe(1);
        const local = run({ MONGO_URI: mongod.getUri() });
        expect(local.out).toContain('refusing a localhost Mongo URI');
        expect(local.code).toBe(1);
    });
});
