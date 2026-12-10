import type { CmsLeaseAcquire } from '../shared/cms-pool-lease';
import { canonicalizeMobile } from '../shared/mobile-utils';
import { CLIENT_CHANNELS_COLLECTION } from './client-channel.schema';
import type { DiscussionClient } from './client-channel-discussion';

/**
 * Per-client channels (owner 2026-12-07). Pure rules + the one Telegram flow on the owner account:
 * create a broadcast channel, set its username, add the CMS bot as admin. Nothing is posted.
 */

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

/** Every mobile that owns (or owned, or has reserved) a client channel, canonical form. Throws on a read error or no db. */
export async function readChannelOwnerMobiles(db: DbLike | undefined | null): Promise<Set<string>> {
    if (!db) throw new Error('clientChannels owner read: no database handle');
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
    mobile?: string | null;
    tgId?: string | null;
    lastActive?: string | null;
}

/** Non-Indian: the canonical mobile does not start with 91 (same test as users.service getDormantAccounts). */
export const isForeignMobile = (mobile: string): boolean => !/^91/.test(mobile);

/**
 * Owner rule v4 (owner 2026-12-07): the bot-repair dormant picker (users.service getDormantAccounts: healthy users
 * doc, idle 30+ days, outside the pools and live clients) with foreignOnly + oldestFirst is the source of truth. On top
 * of it only: non +91, has a tgId, not a main, not already a channel owner. Order is kept (least recently active first).
 * The lease is checked per candidate by the caller.
 */
export function eligibleOwners<T extends OwnerCandidate>(dormant: T[], ctx: { mains: Set<string>; owners: Set<string> }): Array<T & { mobile: string }> {
    const out: Array<T & { mobile: string }> = [];
    const seen = new Set<string>();
    for (const doc of dormant) {
        const mobile = canonMobile(doc.mobile);
        if (!mobile || seen.has(mobile)) continue;
        if (!isForeignMobile(mobile)) continue;
        if (!doc.tgId) continue;
        if (ctx.mains.has(mobile) || ctx.owners.has(mobile)) continue;
        seen.add(mobile);
        out.push({ ...doc, mobile });
    }
    return out;
}

// ---- Telegram flow on the owner account ----

export interface OwnerChannelClient {
    discussion: DiscussionClient;
    connect(): Promise<unknown>;
    checkUsername(username: string): Promise<boolean>;
    createBroadcast(title: string): Promise<{ id: string }>;
    setUsername(channelId: string, username: string): Promise<unknown>;
    addBotAdmin(channelId: string, botUsername: string): Promise<unknown>;
    /**
     * Auto-delete off (owner 2026-12-07): read ttl_period (GetFullChannel), SetHistoryTTL(0) when it is not 0, read it
     * again. `ref` is the channel id when this client created it, else its username (resolved by the owner session).
     */
    clearHistoryTtl(ref: string): Promise<{ before: number; after: number }>;
    /** account.GetDefaultHistoryTTL: the owner's default auto-delete that new chats inherit (read only). */
    defaultHistoryTtl(): Promise<number>;
    destroy(): Promise<unknown>;
}

export interface OwnerDoc {
    mobile?: string | null;
    session?: string | null;
    status?: string | null;
    inUse?: boolean | null;
    inPool?: boolean;
}

export interface OwnerChannelDeps {
    /** The owner account's doc: users session, status 'active' unless expired, inPool when a buffer/promote doc exists. */
    findOwnerDoc(mobile: string): Promise<OwnerDoc | null>;
    primaryMobiles(): Promise<Set<string>>;
    poolKeyBusy(mobile: string, doc: { inUse?: boolean | null }): Promise<{ busy: boolean; reason?: string }>;
    acquireLease(mobile: string): Promise<CmsLeaseAcquire>;
    endLease(lease: CmsLeaseAcquire['lease'], teardownOk: boolean, mobile: string): Promise<void>;
    /** Build (not connect) a client on exactly this session with the mobile's tg-config profile, retries off. */
    createClient(mobile: string, session: string): Promise<OwnerChannelClient>;
}

export interface OwnerChannelSpec {
    title: string;
    usernames: string[];
    botUsername: string;
}

export type OwnerChannelStage = 'precheck' | 'lease' | 'connect' | 'check_username' | 'create' | 'clear_ttl' | 'set_username' | 'add_bot' | 'discussion_read' | 'discussion_create' | 'discussion_prepare' | 'discussion_link' | 'discussion_verify';

export type OwnerChannelResult =
    | { ok: true; channelId: string; username: string }
    | { ok: false; stage: OwnerChannelStage; refused?: string; error?: string; channelId?: string; username?: string };

export type OwnerTtlResult =
    | { ok: true; before: number; after: number; ownerDefault: number | null }
    | { ok: false; stage: OwnerChannelStage; refused?: string; error?: string };

const errText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

type Fail = { ok: false; stage: OwnerChannelStage; refused?: string; error?: string };

/**
 * Shared guard for every owner-session action: precheck -> lease -> build client on the users session -> connect ->
 * `work` -> disconnect -> release the lease. One try, no retry. `work` sets `ctx.stage` as it goes; any error stops
 * and is returned with that stage and its exact text.
 */
export async function withOwnerSession<R extends { ok: boolean }>(
    input: string,
    deps: OwnerChannelDeps,
    work: (client: OwnerChannelClient, ctx: { stage: OwnerChannelStage; leaseLost(): boolean }) => Promise<R>,
    onError: (stage: OwnerChannelStage, error: string) => R,
): Promise<R | Fail> {
    // Every step up to the lease runs before any Telegram call: a throw here is a stage result, never an exception,
    // so the caller knows no channel can exist (owner 2026-12-07).
    let doc: Awaited<ReturnType<OwnerChannelDeps['findOwnerDoc']>>;
    let primaries: Set<string>;
    try {
        doc = await deps.findOwnerDoc(input);
        primaries = await deps.primaryMobiles();
    } catch (error) {
        return { ok: false, stage: 'precheck', error: errText(error) };
    }
    const mobile = typeof doc?.mobile === 'string' && doc.mobile.trim() ? doc.mobile.trim() : input;
    if (!doc) return { ok: false, stage: 'precheck', refused: 'no_user_doc' };
    if (doc.status !== 'active') return { ok: false, stage: 'precheck', refused: `status_${doc.status ?? 'missing'}` };
    if (doc.inUse === true) return { ok: false, stage: 'precheck', refused: 'in_use' };
    if (doc.inPool === true) return { ok: false, stage: 'precheck', refused: 'in_pool' };
    const poolSession = typeof doc.session === 'string' ? doc.session.trim() : '';
    if (!poolSession) return { ok: false, stage: 'precheck', refused: 'no_session' };
    if (primaries.has(mobile)) return { ok: false, stage: 'precheck', refused: 'is_main' };
    let lease: Awaited<ReturnType<OwnerChannelDeps['acquireLease']>>;
    try {
        const use = await deps.poolKeyBusy(mobile, doc);
        if (use.busy) return { ok: false, stage: 'lease', refused: `busy_${use.reason ?? 'unknown'}` };
        lease = await deps.acquireLease(mobile);
    } catch (error) {
        return { ok: false, stage: 'lease', error: errText(error) };
    }
    if (!lease.ok) return { ok: false, stage: 'lease', refused: `lease_${lease.reason ?? 'unknown'}` };

    let client: OwnerChannelClient | null = null;
    let teardownOk = true;
    const ctx = { stage: 'connect' as OwnerChannelStage, leaseLost: (): boolean => lease.lease?.lost === true };
    try {
        client = await deps.createClient(mobile, poolSession);
        const built = client;
        lease.lease?.onLost?.(() => { void built.destroy().catch(() => undefined); });
        if (ctx.leaseLost()) return onError(ctx.stage, 'cms lease lost');
        await client.connect();
        return await work(client, ctx);
    } catch (error) {
        return onError(ctx.stage, errText(error));
    } finally {
        if (client) {
            try { await client.destroy(); } catch { teardownOk = false; }
        }
        await deps.endLease(lease.lease, teardownOk, mobile);
    }
}

/** SetHistoryTTL(0) result check: anything but 0 after the call is an error (exact values in the text). */
async function clearTtlOrThrow(client: OwnerChannelClient, ref: string): Promise<{ before: number; after: number }> {
    const ttl = await client.clearHistoryTtl(ref);
    if (ttl.after !== 0) throw new Error(`ttl_period ${ttl.after} after SetHistoryTTL(0) (before ${ttl.before})`);
    return ttl;
}

/**
 * One try, no retry: precheck -> lease -> connect -> first free username (at most USERNAME_TRIES) -> create broadcast
 * channel -> auto-delete off (a new channel inherits the owner's default TTL; owner 2026-12-07) -> set username ->
 * add the bot as admin -> disconnect -> release the lease. Any error stops the flow and is returned with its stage
 * and exact text (and the channel id when the channel was already created).
 */
export async function createChannelOnOwner(input: string, spec: OwnerChannelSpec, deps: OwnerChannelDeps): Promise<OwnerChannelResult> {
    let channelId: string | undefined;
    let username: string | null = null;
    // The chosen username travels with every failure after the check, so a kept reservation records the real one.
    const fail = (stage: OwnerChannelStage, error: string): OwnerChannelResult => ({
        ok: false, stage, error, ...(channelId ? { channelId } : {}), ...(username ? { username } : {}),
    });
    return withOwnerSession<OwnerChannelResult>(input, deps, async (client, ctx) => {
        ctx.stage = 'check_username';
        for (const candidate of spec.usernames.slice(0, USERNAME_TRIES)) {
            if (ctx.leaseLost()) return fail(ctx.stage, 'cms lease lost');
            if (await client.checkUsername(candidate)) { username = candidate; break; }
        }
        if (!username) return fail(ctx.stage, `USERNAME_OCCUPIED: ${spec.usernames.slice(0, USERNAME_TRIES).join(', ')}`);

        ctx.stage = 'create';
        if (ctx.leaseLost()) return fail(ctx.stage, 'cms lease lost');
        channelId = (await client.createBroadcast(spec.title)).id;

        ctx.stage = 'clear_ttl';
        if (ctx.leaseLost()) return fail(ctx.stage, 'cms lease lost');
        await clearTtlOrThrow(client, channelId);

        ctx.stage = 'set_username';
        if (ctx.leaseLost()) return fail(ctx.stage, 'cms lease lost');
        await client.setUsername(channelId, username);

        ctx.stage = 'add_bot';
        if (ctx.leaseLost()) return fail(ctx.stage, 'cms lease lost');
        await client.addBotAdmin(channelId, spec.botUsername);

        return { ok: true, channelId, username };
    }, fail);
}

/**
 * Auto-delete off on an existing client channel, from its owner session (owner 2026-12-07). Same guards and lease as
 * creation. Also reads the owner's default TTL (the cause when a new channel came out with auto-delete on).
 */
export async function clearChannelTtlOnOwner(input: string, username: string, deps: OwnerChannelDeps): Promise<OwnerTtlResult> {
    const fail = (stage: OwnerChannelStage, error: string): OwnerTtlResult => ({ ok: false, stage, error });
    return withOwnerSession<OwnerTtlResult>(input, deps, async (client, ctx) => {
        ctx.stage = 'clear_ttl';
        if (ctx.leaseLost()) return fail(ctx.stage, 'cms lease lost');
        let ownerDefault: number | null = null;
        try { ownerDefault = await client.defaultHistoryTtl(); } catch { ownerDefault = null; }
        const ttl = await clearTtlOrThrow(client, username);
        return { ok: true, before: ttl.before, after: ttl.after, ownerDefault };
    }, fail);
}
