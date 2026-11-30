/**
 * accountLeases helpers for regression specs: seed a lease doc in one of the contract states (contracts/lease-cases.json)
 * and read it back. Writes go to the in-memory Mongo of the spec only.
 */
import { randomUUID } from 'crypto';

export interface LeaseStateSpec {
    holder: 'live' | 'parked' | 'cms' | null;
    untilMs: number;
    renewedMs: number;
}

export interface NativeDb {
    collection(name: string): any;
}

export function otherHostOwner(kind: string): string {
    return `${kind}:contract-other-host:999999:${randomUUID()}`;
}

export function holderOf(kind: 'live' | 'parked' | 'cms', owner = otherHostOwner(kind)): { kind: string; owner: string; app: string } {
    const app = kind === 'cms' ? 'cms' : kind === 'live' ? 'tg-aut' : 'promote';
    return { kind, owner, app };
}

/** Insert (replace) the lease doc `_id` in `state`. Returns the stored doc. */
export async function seedLease(db: NativeDb, id: string, state: LeaseStateSpec | null, extra: Record<string, unknown> = {}): Promise<any> {
    const coll = db.collection('accountLeases');
    await coll.deleteOne({ _id: id });
    if (state === null) return null;
    const now = Date.now();
    const doc = {
        _id: id,
        holder: state.holder ? holderOf(state.holder) : null,
        until: new Date(now + state.untilMs),
        renewedAt: new Date(now + state.renewedMs),
        acquiredAt: new Date(now + state.renewedMs - 60_000),
        fence: 5,
        preemptRequested: null,
        gcAt: new Date(now + 24 * 60 * 60 * 1000),
        ...extra,
    };
    await coll.insertOne(doc);
    return doc;
}

export async function readLease(db: NativeDb, id: string): Promise<any> {
    return db.collection('accountLeases').findOne({ _id: id });
}
