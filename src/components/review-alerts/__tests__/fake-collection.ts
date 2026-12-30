/**
 * In-memory stand-in for the native Mongo collection calls ReviewAlertsService makes (no mongod). Each call yields
 * once before it runs and then runs whole, like one Mongo document write: two services sharing a FakeCollection
 * interleave between calls, never inside one. Unique keys: _id and the given fields.
 */
type Doc = Record<string, any>;

const isOps = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v) && Object.keys(v).some((k) => k.startsWith('$'));
const val = (v: unknown) => (v instanceof Date ? v.getTime() : v);
const get = (doc: Doc, path: string) => path.split('.').reduce<any>((o, k) => (o == null ? undefined : o[k]), doc);

export function matches(doc: Doc, filter: Doc): boolean {
    return Object.entries(filter).every(([k, cond]) => {
        if (k === '$or') return (cond as Doc[]).some((f) => matches(doc, f));
        if (k === '$and') return (cond as Doc[]).every((f) => matches(doc, f));
        const v = get(doc, k);
        if (!isOps(cond)) return val(v) === val(cond);
        return Object.entries(cond).every(([op, arg]) => {
            switch (op) {
                case '$lt': return v !== undefined && v !== null && (val(v) as number) < (val(arg) as number);
                case '$lte': return v !== undefined && v !== null && (val(v) as number) <= (val(arg) as number);
                case '$gt': return v !== undefined && v !== null && (val(v) as number) > (val(arg) as number);
                case '$gte': return v !== undefined && v !== null && (val(v) as number) >= (val(arg) as number);
                case '$ne': return val(v) !== val(arg);
                case '$in': return (arg as unknown[]).map(val).includes(val(v));
                case '$nin': return !(arg as unknown[]).map(val).includes(val(v));
                case '$exists': return (v !== undefined) === !!arg;
                default: throw new Error(`fake collection: unsupported operator ${op}`);
            }
        });
    });
}

const clone = <T>(d: T): T => (d === null || d === undefined ? d : structuredClone(d));

export class FakeCollection {
    docs: Doc[] = [];
    /** Every call, by method name (the "one cheap check" tests read it). */
    calls: string[] = [];
    private seq = 0;

    constructor(private readonly unique: string[] = []) {}

    private async enter(name: string) {
        this.calls.push(name);
        await Promise.resolve();
    }

    private dup(doc: Doc, except?: Doc): boolean {
        return this.docs.some((d) => d !== except && (val(d._id) === val(doc._id) || this.unique.some((u) => d[u] !== undefined && val(d[u]) === val(doc[u]))));
    }

    async findOne(filter: Doc, options: { sort?: Record<string, 1 | -1> } = {}): Promise<Doc | null> {
        await this.enter('findOne');
        let list = this.docs.filter((d) => matches(d, filter));
        const sort = options.sort ? Object.entries(options.sort)[0] : null;
        if (sort) list = [...list].sort((a, b) => ((val(a[sort[0]]) as number) - (val(b[sort[0]]) as number)) * sort[1]);
        return clone(list[0] ?? null);
    }

    find(filter: Doc) {
        return { toArray: async () => { await this.enter('find'); return this.docs.filter((d) => matches(d, filter)).map(clone); } };
    }

    async countDocuments(filter: Doc): Promise<number> {
        await this.enter('countDocuments');
        return this.docs.filter((d) => matches(d, filter)).length;
    }

    async insertOne(doc: Doc): Promise<{ insertedId: unknown }> {
        await this.enter('insertOne');
        const d = clone({ _id: doc._id ?? `oid${++this.seq}`, ...doc });
        if (this.dup(d)) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
        this.docs.push(d);
        return { insertedId: d._id };
    }

    async updateOne(filter: Doc, update: Doc, options: { upsert?: boolean } = {}): Promise<{ matchedCount: number; modifiedCount: number; upsertedCount: number }> {
        await this.enter('updateOne');
        const found = this.docs.find((d) => matches(d, filter));
        if (found) {
            apply(found, update, false);
            return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
        }
        if (!options.upsert) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
        const d: Doc = {};
        for (const [k, v] of Object.entries(filter)) if (!k.startsWith('$') && !isOps(v)) d[k] = v;
        apply(d, update, true);
        d._id = d._id ?? `oid${++this.seq}`;
        if (this.dup(d)) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
        this.docs.push(d);
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
    }

    async deleteOne(filter: Doc): Promise<{ deletedCount: number }> {
        await this.enter('deleteOne');
        const i = this.docs.findIndex((d) => matches(d, filter));
        if (i >= 0) this.docs.splice(i, 1);
        return { deletedCount: i >= 0 ? 1 : 0 };
    }
}

function apply(doc: Doc, update: Doc, insert: boolean): void {
    for (const [k, v] of Object.entries(update.$set ?? {})) doc[k] = clone(v);
    if (insert) for (const [k, v] of Object.entries(update.$setOnInsert ?? {})) doc[k] = clone(v);
    for (const [k, v] of Object.entries(update.$inc ?? {})) doc[k] = (doc[k] ?? 0) + (v as number);
    for (const k of Object.keys(update.$unset ?? {})) delete doc[k];
}

/** A db with named FakeCollections (controlPlaneJobRuns etc.). */
export class FakeDb {
    private readonly cols = new Map<string, FakeCollection>();
    collection(name: string): FakeCollection {
        if (!this.cols.has(name)) this.cols.set(name, new FakeCollection());
        return this.cols.get(name)!;
    }
}
