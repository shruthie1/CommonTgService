/**
 * L3 contract tests (design section 9.1): the shared fixtures in contracts/ run against CMS's REAL filters on an
 * in-memory Mongo. tg-platform runs the same fixtures through its own code (tests/contract/contract.test.mjs).
 * A case where today's code differs from the design is a pinned bug (pinned-bug.ts): green while the bug is there,
 * red when it is fixed without flipping the case.
 */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient, Db } from 'mongodb';
import isPermanentError from '../../utils/isPermanentError';
import { acquireCmsPoolLease, CMS_LEASE_HOLDER } from '../../components/shared/cms-pool-lease';
import { checkPoolSessionInUse } from '../../components/shared/pool-session-in-use';
import {
    isAccountWideReason,
    isDuplicateKeyCollision,
    isSessionScopedReason,
    sameSessionKey,
    sessionKey,
} from '../../components/shared/session-retire-guard';
import { CONTRACTS_DIR, contractsSha, readContract, SIBLING_CONTRACTS_DIR } from '../support/contracts';
import { keyIdOf } from '../support/fake-telegram';
import { runPinned } from '../support/pinned-bug';
import { seedLease } from '../support/lease-docs';

/** Same constant in tg-platform tests/contract/contract.test.mjs. Change both in the same stage. */
const CONTRACT_SHA256 = 'f9a70c5754776ceef0d906544547c851ab76af0bd0b7963b43df20562ada08bb';

const leaseCases = readContract('lease-cases.json');
const errorClasses = readContract('error-classes.json');
const keyVectors = readContract('keyid-vectors.json');
const enums = readContract('enums.json');
const leaseFields = readContract('lease-fields.json');

async function maybePinned(pin: { id: string } | undefined, fn: () => unknown): Promise<void> {
    if (!pin) { await fn(); return; }
    await runPinned(pin.id, fn, new RegExp(`\\[${pin.id.replace('.', '\\.')}\\]`));
}

function check(cond: unknown, tag: string, msg: string): void {
    if (!cond) throw new Error(`[${tag}] ${msg}`);
}

describe('contracts: files', () => {
    test('contracts/ sha256 matches the pinned constant (same in both repos)', () => {
        expect(contractsSha()).toBe(CONTRACT_SHA256);
    });

    const sibling = fs.existsSync(SIBLING_CONTRACTS_DIR) ? test : test.skip;
    sibling('contracts/ has the same bytes as the sibling tg-platform checkout', () => {
        const mine = fs.readdirSync(CONTRACTS_DIR).sort();
        expect(fs.readdirSync(SIBLING_CONTRACTS_DIR).sort()).toEqual(mine);
        for (const name of mine) {
            expect(fs.readFileSync(path.join(SIBLING_CONTRACTS_DIR, name)).equals(fs.readFileSync(path.join(CONTRACTS_DIR, name)))).toBe(true);
        }
    });

    test('enums: report classes are the classifier classes; the CMS holder kind is a lease kind', () => {
        expect(enums.reportClass).toEqual(errorClasses.classes);
        expect(enums.leaseKind).toContain(CMS_LEASE_HOLDER.kind);
    });
});

describe('contracts: keyId golden vectors (real GramJS decoder)', () => {
    const idOfHex = (k: string | null) => (k && k.startsWith('key:') ? createHash('sha256').update(Buffer.from(k.slice(4), 'hex')).digest('hex') : null);

    test.each(keyVectors.vectors.map((v: any) => [v.name, v]))('%s decodes to its keyId', (_n, v: any) => {
        expect(idOfHex(sessionKey(v.session))).toBe(keyVectors.keys[v.key]);
        expect(keyIdOf(v.session)).toBe(keyVectors.keys[v.key]);
    });

    test('the same key in every serialization is one key; another key is not', () => {
        const a = keyVectors.vectors.filter((v: any) => v.key === 'A');
        const b = keyVectors.vectors.find((v: any) => v.key === 'B');
        for (const x of a) for (const y of a) expect(sameSessionKey(x.session, y.session)).toBe(true);
        for (const x of a) expect(sameSessionKey(x.session, b.session)).toBe(false);
    });

    test('invalid strings never decode to a key', () => {
        for (const s of keyVectors.invalid) expect(idOfHex(sessionKey(s))).toBeNull();
    });
});

describe('contracts: error classifier (exact token, no substring)', () => {
    const permanentOf = (c: any) => c.class === 'key_dead' || c.class === 'account_dead';
    const cmsClass = (text: string) => isAccountWideReason(text) ? 'account_dead'
        : isDuplicateKeyCollision(text) ? 'key_collision'
            : isSessionScopedReason(text) ? 'key_dead' : 'transient';

    for (const c of errorClasses.cases) {
        if (!c.raw) {
            test(`retire guard class: ${c.id}`, () => {
                expect(cmsClass(c.message)).toBe(c.class);
            });
        }
        const pin = c.pin?.cms;
        test(`isPermanentError: ${c.id}${pin ? ` [pinned ${pin.id}, stage ${pin.stage}]` : ''}`, () => maybePinned(pin, () => {
            const got = isPermanentError({ message: c.message, error: c.raw ? { message: c.raw } : undefined });
            check(got === permanentOf(c), pin?.id ?? 'P1', `${c.id}: isPermanentError=${got}, contract says class ${c.class}`);
        }));
    }
});

describe('contracts: accountLeases on real Mongo (CMS filters)', () => {
    let mongod: MongoMemoryServer;
    let client: MongoClient;
    let db: Db;
    beforeAll(async () => {
        mongod = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
        client = await MongoClient.connect(mongod.getUri());
        db = client.db('contract');
    }, 120_000);
    afterAll(async () => {
        await client?.close();
        await mongod?.stop();
    });

    const MOBILE = leaseCases.mobile as string;
    const idOf = (c: any) => (c.leaseId === 'key:A' ? `key:${keyVectors.keys.A}` : MOBILE);
    const acquired: Array<{ release(): Promise<void> }> = [];
    afterEach(async () => { for (const l of acquired.splice(0)) await l.release(); });

    for (const c of leaseCases.cases.filter((x: any) => x.repo === 'cms')) {
        test(`${c.id} -> ${c.expect}${c.pin ? ` [pinned ${c.pin.id}, stage ${c.pin.stage}]` : ''}`, () => maybePinned(c.pin, async () => {
            const id = idOf(c);
            await seedLease(db, id, leaseCases.states[c.state]);
            if (c.requester === 'cms_acquire') {
                const r = await acquireCmsPoolLease(db as any, id);
                if (r.ok && r.lease) acquired.push(r.lease);
                // Codex r1 #7: only a `held` refusal is a contract refusal; a store error is a setup failure, never the pin.
                // Today CMS has no key: leases at all (acquire answers not_a_phone for every key: id), so a key: refusal is
                // not_a_phone, not held: the key_free pin (D1.3) is that gap, and key: refuse rows pass for that reason.
                const refusals = id.startsWith('key:') ? ['held', 'not_a_phone'] : ['held'];
                if (!r.ok) check(refusals.includes(r.reason), 'L3-setup', `${c.id}: acquire failed with ${r.reason} (${r.detail ?? ''}), not ${refusals.join('/')}`);
                check((r.ok ? 'take' : 'refuse') === c.expect, c.pin?.id ?? 'L3', `${c.id}: acquire ${r.ok ? 'took' : `refused (${r.reason})`}, contract says ${c.expect}`);
            } else if (c.requester === 'cms_busy') {
                const v = await checkPoolSessionInUse(db as any, id, { inUse: false });
                check(!(v.busy && (v as any).reason === 'read_error'), 'L3-setup', `${c.id}: busy only because the lease read failed`);
                check((v.busy ? 'busy' : 'free') === c.expect, c.pin?.id ?? 'L3', `${c.id}: verdict ${v.busy ? `busy (${(v as any).reason})` : 'free'}, contract says ${c.expect}`);
            } else {
                throw new Error(`unknown cms requester ${c.requester}`);
            }
        }));
    }

    test('release_after_takeover: a CMS holder whose lease was taken over leaves the new holder alone', async () => {
        const r = await acquireCmsPoolLease(db as any, MOBILE);
        expect(r.ok).toBe(true);
        await db.collection('accountLeases').updateOne({ _id: MOBILE as any }, { $set: { holder: { kind: 'live', owner: 'live:other:1:x', app: 'tg-aut' }, until: new Date(Date.now() + 600_000) }, $inc: { fence: 1 } });
        await r.lease!.release();
        const doc = await db.collection('accountLeases').findOne({ _id: MOBILE as any });
        expect(doc!.holder).toEqual({ kind: 'live', owner: 'live:other:1:x', app: 'tg-aut' });
    });

    test('lease fields: CMS writes only contract fields on acquire', async () => {
        await db.collection('accountLeases').deleteOne({ _id: MOBILE as any });
        const r = await acquireCmsPoolLease(db as any, MOBILE);
        acquired.push(r.lease!);
        const doc = await db.collection('accountLeases').findOne({ _id: MOBILE as any });
        for (const k of Object.keys(doc!)) expect(leaseFields.fields).toContain(k);
        for (const k of leaseFields.writtenOnAcquire) expect(Object.keys(doc!)).toContain(k);
        for (const k of Object.keys(doc!.holder)) expect(leaseFields.holderFields).toContain(k);
    });

    const pin = leaseFields.holderBuild.pin.cms;
    test(`${pin.id} lease fields: CMS holder writes holder.build [pinned bug, flips in stage ${pin.stage}]`, () => runPinned(pin.id, async () => {
        await db.collection('accountLeases').deleteOne({ _id: MOBILE as any });
        const r = await acquireCmsPoolLease(db as any, MOBILE);
        acquired.push(r.lease!);
        const doc = await db.collection('accountLeases').findOne({ _id: MOBILE as any });
        check(typeof doc!.holder.build === 'string' && doc!.holder.build.length > 0, pin.id, 'CMS lease holder has no build stamp');
    }, /\[A0\.1\]/));
});
