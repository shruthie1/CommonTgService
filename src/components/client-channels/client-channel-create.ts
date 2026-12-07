import type { CmsLeaseAcquire } from '../shared/cms-pool-lease';
import { canonicalizeMobile } from '../shared/mobile-utils';
import { CLIENT_CHANNELS_COLLECTION } from './client-channel.schema';

/**
 * Per-client channels (owner 2026-12-07). Pure rules + the one Telegram flow on the owner account:
 * create a broadcast channel, set its username, add the CMS bot as admin. Nothing is posted.
 */

export const OWNER_CONNECT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const USERNAME_TRIES = 3;

/** Canonical mobile (digits, no '+'), or null when it is not a phone number. */
export function canonMobile(value: unknown): string | null {
    try { return canonicalizeMobile(String(value ?? '')); } catch { return null; }
}

interface CollectionLike {
    find(filter: Record<string, unknown>, options?: Record<string, unknown>): { toArray(): Promise<Array<Record<string, unknown>>> };
}
export interface DbLike {
    collection(name: string): CollectionLike;
}

/** Every mobile that owns (or owned) a client channel, canonical form. Throws on a read error. */
export async function readChannelOwnerMobiles(db: DbLike | undefined | null): Promise<Set<string>> {
    if (!db) return new Set();
    const rows = await db.collection(CLIENT_CHANNELS_COLLECTION)
        .find({ ownerMobile: { $type: 'string' } }, { projection: { _id: 0, ownerMobile: 1 } })
        .toArray();
    const out = new Set<string>();
    for (const row of rows) {
        const m = canonMobile(row.ownerMobile);
        if (m) out.add(m);
    }
    return out;
}

/** Owner mobiles in both stored forms (with and without '+'), for a Mongo $nin next to pool mobiles. */
export function ownerMobileForms(owners: Set<string>): string[] {
    const out: string[] = [];
    for (const m of owners) out.push(m, `+${m}`);
    return out;
}

export const personaOf = (clientId: string): string => String(clientId).replace(/\d+$/, '').toLowerCase();
const clientNumber = (clientId: string): string => String(clientId).match(/(\d+)$/)?.[1] ?? '1';

/** divya2 -> divya_vc_2, divya_vc_2_1, divya_vc_2_2. */
export function usernameVariants(clientId: string): string[] {
    const base = `${personaOf(clientId)}_vc_${clientNumber(clientId)}`;
    return [base, `${base}_1`, `${base}_2`].slice(0, USERNAME_TRIES);
}

export interface OwnerCandidate {
    mobile: string;
    clientId?: string | null;
    status?: string | null;
    spamStatus?: string | null;
    inUse?: boolean | null;
    hasSession?: boolean;
    lastConnectedAt?: Date | string | null;
    lastHealthCheckAttemptAt?: Date | string | null;
}

const ts = (v: Date | string | null | undefined): number => {
    if (!v) return 0;
    const t = new Date(v).getTime();
    return Number.isFinite(t) ? t : 0;
};

/**
 * Owner rule (owner 2026-12-07): buffer, active, SpamBot harsh (never swap supply), not inUse, has a pool session, not a
 * main, not already an owner, connected within 7 days and no failed health check since that connect.
 */
export function isEligibleOwner(doc: OwnerCandidate, ctx: { mains: Set<string>; owners: Set<string>; now: number }): boolean {
    const mobile = canonMobile(doc.mobile);
    if (!mobile) return false;
    if (doc.status !== 'active') return false;
    if (doc.spamStatus !== 'harsh') return false;
    if (doc.inUse === true) return false;
    if (doc.hasSession !== true) return false;
    if (ctx.mains.has(mobile) || ctx.owners.has(mobile)) return false;
    const connected = ts(doc.lastConnectedAt);
    if (!connected || ctx.now - connected > OWNER_CONNECT_MAX_AGE_MS) return false;
    if (ts(doc.lastHealthCheckAttemptAt) > connected) return false;
    return true;
}

/** Same persona's pools first (divya1 / divya2 for divya2), else any; random within the tier. */
export function pickOwner<T extends OwnerCandidate>(eligible: T[], clientId: string, rng: () => number = Math.random): T | null {
    const persona = personaOf(clientId);
    const same = eligible.filter((d) => d.clientId && personaOf(d.clientId) === persona);
    const tier = same.length ? same : eligible;
    if (!tier.length) return null;
    return tier[Math.min(tier.length - 1, Math.floor(rng() * tier.length))];
}

/** Lowest clientId among the clients sharing a channel keeps it (reused); every other one gets a new channel. */
export function channelRole(clientId: string, channelLink: string, all: Array<{ clientId: string; channelLink?: string | null }>): 'reused' | 'new' {
    const key = String(channelLink ?? '').trim().toLowerCase();
    const sharers = all.filter((c) => String(c.channelLink ?? '').trim().toLowerCase() === key).map((c) => c.clientId).sort();
    return !sharers.length || sharers[0] === clientId ? 'reused' : 'new';
}

// ---- Telegram flow on the owner account ----

export interface OwnerChannelClient {
    connect(): Promise<unknown>;
    checkUsername(username: string): Promise<boolean>;
    createBroadcast(title: string): Promise<{ id: string }>;
    setUsername(channelId: string, username: string): Promise<unknown>;
    addBotAdmin(channelId: string, botUsername: string): Promise<unknown>;
    destroy(): Promise<unknown>;
}

export interface OwnerChannelDeps {
    findPoolDoc(mobile: string): Promise<{ mobile?: string | null; session?: string | null; status?: string | null; inUse?: boolean | null } | null>;
    primaryMobiles(): Promise<Set<string>>;
    poolKeyBusy(mobile: string, doc: { inUse?: boolean | null }): Promise<{ busy: boolean; reason?: string }>;
    acquireLease(mobile: string): Promise<CmsLeaseAcquire>;
    endLease(lease: CmsLeaseAcquire['lease'], teardownOk: boolean, mobile: string): Promise<void>;
    /** Build (not connect) a client on exactly this pool session with the mobile's tg-config profile, retries off. */
    createClient(mobile: string, poolSession: string): Promise<OwnerChannelClient>;
}

export interface OwnerChannelSpec {
    title: string;
    usernames: string[];
    botUsername: string;
}

export type OwnerChannelStage = 'precheck' | 'lease' | 'connect' | 'check_username' | 'create' | 'set_username' | 'add_bot';

export type OwnerChannelResult =
    | { ok: true; channelId: string; username: string }
    | { ok: false; stage: OwnerChannelStage; refused?: string; error?: string; channelId?: string };

const errText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * One try, no retry: precheck -> lease -> connect -> first free username (at most USERNAME_TRIES) -> create broadcast
 * channel -> set username -> add the bot as admin -> disconnect -> release the lease. Any error stops the flow and is
 * returned with its stage and exact text (and the channel id when the channel was already created).
 */
export async function createChannelOnOwner(input: string, spec: OwnerChannelSpec, deps: OwnerChannelDeps): Promise<OwnerChannelResult> {
    const doc = await deps.findPoolDoc(input);
    const mobile = typeof doc?.mobile === 'string' && doc.mobile.trim() ? doc.mobile.trim() : input;
    if (!doc) return { ok: false, stage: 'precheck', refused: 'not_a_pool_doc' };
    if (doc.status !== 'active') return { ok: false, stage: 'precheck', refused: `status_${doc.status ?? 'missing'}` };
    if (doc.inUse === true) return { ok: false, stage: 'precheck', refused: 'in_use' };
    const poolSession = typeof doc.session === 'string' ? doc.session.trim() : '';
    if (!poolSession) return { ok: false, stage: 'precheck', refused: 'no_pool_session' };
    if ((await deps.primaryMobiles()).has(mobile)) return { ok: false, stage: 'precheck', refused: 'is_main' };
    const use = await deps.poolKeyBusy(mobile, doc);
    if (use.busy) return { ok: false, stage: 'lease', refused: `busy_${use.reason ?? 'unknown'}` };
    const lease = await deps.acquireLease(mobile);
    if (!lease.ok) return { ok: false, stage: 'lease', refused: `lease_${lease.reason ?? 'unknown'}` };

    let client: OwnerChannelClient | null = null;
    let teardownOk = true;
    let stage: OwnerChannelStage = 'connect';
    let channelId: string | undefined;
    const leaseLost = (): boolean => lease.lease?.lost === true;
    const lost = (): OwnerChannelResult => ({ ok: false, stage, error: 'cms lease lost', ...(channelId ? { channelId } : {}) });
    try {
        client = await deps.createClient(mobile, poolSession);
        const built = client;
        lease.lease?.onLost?.(() => { void built.destroy().catch(() => undefined); });
        if (leaseLost()) return lost();
        await client.connect();

        stage = 'check_username';
        let username: string | null = null;
        for (const candidate of spec.usernames.slice(0, USERNAME_TRIES)) {
            if (leaseLost()) return lost();
            if (await client.checkUsername(candidate)) { username = candidate; break; }
        }
        if (!username) return { ok: false, stage, error: `USERNAME_OCCUPIED: ${spec.usernames.slice(0, USERNAME_TRIES).join(', ')}` };

        stage = 'create';
        if (leaseLost()) return lost();
        channelId = (await client.createBroadcast(spec.title)).id;

        stage = 'set_username';
        if (leaseLost()) return lost();
        await client.setUsername(channelId, username);

        stage = 'add_bot';
        if (leaseLost()) return lost();
        await client.addBotAdmin(channelId, spec.botUsername);

        return { ok: true, channelId, username };
    } catch (error) {
        return { ok: false, stage, error: errText(error), ...(channelId ? { channelId } : {}) };
    } finally {
        if (client) {
            try { await client.destroy(); } catch { teardownOk = false; }
        }
        await deps.endLease(lease.lease, teardownOk, mobile);
    }
}
