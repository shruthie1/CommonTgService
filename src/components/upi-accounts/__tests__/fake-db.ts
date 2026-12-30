/** In-memory stand-in for the native Mongo calls UpiAccountsService makes (no mongod). */
type Doc = Record<string, any>;

const isOps = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v) && Object.keys(v).some((k) => k.startsWith('$'));
const val = (v: unknown) => (v instanceof Date ? v.getTime() : v);
const get = (doc: Doc, path: string) => path.split('.').reduce<any>((o, k) => (o == null ? undefined : o[k]), doc);
const clone = <T>(v: T): T => (v instanceof Date ? (new Date(v.getTime()) as any) : Array.isArray(v) ? (v.map(clone) as any)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v as Doc).map(([k, x]) => [k, clone(x)])) as any : v);

export function matches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([k, cond]) => {
    if (k === '$or') return (cond as Doc[]).some((f) => matches(doc, f));
    const v = get(doc, k);
    if (cond === null) return v === null || v === undefined;
    if (!isOps(cond)) return val(v) === val(cond);
    return Object.entries(cond).every(([op, arg]) => {
      switch (op) {
        case '$lt': return v != null && (val(v) as number) < (val(arg) as number);
        case '$gt': return v != null && (val(v) as number) > (val(arg) as number);
        case '$in': return (arg as unknown[]).map(val).includes(val(v));
        case '$exists': return (v !== undefined) === !!arg;
        default: throw new Error(`fake: unsupported operator ${op}`);
      }
    });
  });
}

let seq = 0;
export class FakeCollection {
  docs: Doc[] = [];
  constructor(private readonly unique: string[] = []) {}

  private dup(doc: Doc, except?: Doc) {
    for (const k of ['_id', ...this.unique]) {
      if (doc[k] === undefined) continue;
      if (this.docs.some((d) => d !== except && val(d[k]) === val(doc[k]))) throw Object.assign(new Error(`E11000 duplicate key ${k}`), { code: 11000 });
    }
  }

  async findOne(filter: Doc) { const d = this.docs.find((x) => matches(x, filter)); return d ? clone(d) : null; }
  find(filter: Doc, options: { sort?: Record<string, 1 | -1>; limit?: number } = {}) {
    let rows = this.docs.filter((d) => matches(d, filter)).map(clone);
    if (options.sort) {
      const [[k, dir]] = Object.entries(options.sort);
      rows = rows.sort((a, b) => ((val(get(a, k)) as any) > (val(get(b, k)) as any) ? 1 : (val(get(a, k)) as any) < (val(get(b, k)) as any) ? -1 : 0) * dir);
    }
    if (options.limit) rows = rows.slice(0, options.limit);
    return { toArray: async () => rows };
  }
  async insertOne(doc: Doc) {
    const d = clone(doc);
    if (d._id === undefined) d._id = `id${++seq}`;
    this.dup(d);
    this.docs.push(d);
    return { insertedId: d._id };
  }
  private apply(d: Doc, update: Doc) {
    for (const [k, v] of Object.entries(update.$set ?? {})) d[k] = clone(v);
    for (const k of Object.keys(update.$unset ?? {})) delete d[k];
  }
  async updateOne(filter: Doc, update: Doc) {
    const d = this.docs.find((x) => matches(x, filter));
    if (!d) return { matchedCount: 0, modifiedCount: 0 };
    this.apply(d, update);
    return { matchedCount: 1, modifiedCount: 1 };
  }
  async updateMany(filter: Doc, update: Doc) {
    const ds = this.docs.filter((x) => matches(x, filter));
    for (const d of ds) this.apply(d, update);
    return { matchedCount: ds.length };
  }
  async replaceOne(filter: Doc, doc: Doc) {
    const i = this.docs.findIndex((x) => matches(x, filter));
    if (i < 0) return { matchedCount: 0 };
    const next = { ...clone(doc), _id: this.docs[i]._id };
    this.dup(next, this.docs[i]);
    this.docs[i] = next;
    return { matchedCount: 1 };
  }
  async countDocuments(filter: Doc) { return this.docs.filter((d) => matches(d, filter)).length; }
}

export class FakeDb {
  cols = new Map<string, FakeCollection>();
  collection(name: string): FakeCollection {
    if (!this.cols.has(name)) this.cols.set(name, new FakeCollection(name === 'upiAccounts' ? ['code'] : []));
    return this.cols.get(name)!;
  }
  /** Deep copy of every collection, to prove a dry run wrote nothing. */
  snapshot(): string { return JSON.stringify([...this.cols].map(([k, c]) => [k, c.docs])); }
}
