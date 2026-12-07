import type { CmsLeaseAcquire } from './cms-pool-lease';

/**
 * Read-only list of an account's Telegram sessions (account.GetAuthorizations) on its POOL key (owner 2026-12-07,
 * divya revocation hunt). Nothing else is sent to Telegram and nothing is written: no users.session fallback, no
 * connection manager (its connect-error path expires the account), no retire, no reset. The result carries no auth
 * hash, so nothing in it can be passed to resetAuthorization.
 *
 * Order: pool doc active, inUse not true, not a main -> checkPoolSessionInUse not busy -> CMS lease -> connect with
 * the pool session -> GetAuthorizations -> disconnect -> release the lease (abandoned if the disconnect failed).
 */

export interface PoolAuthorizationRow {
    current: boolean;
    apiId: number | null;
    appName: string | null;
    appVersion: string | null;
    deviceModel: string | null;
    platform: string | null;
    systemVersion: string | null;
    dateCreated: string | null;
    dateActive: string | null;
    country: string | null;
    ipPrefix: string | null;
}

export type PoolAuthorizationsResult =
    | { ok: true; mobile: string; sessions: PoolAuthorizationRow[] }
    | { ok: false; mobile: string; refused?: string; error?: string };

export interface PoolAuthClient {
    connect(): Promise<unknown>;
    getAuthorizations(): Promise<{ authorizations: Array<Record<string, unknown>> }>;
    destroy(): Promise<unknown>;
}

export interface PoolAuthDeps {
    findPoolDoc(mobile: string): Promise<{ mobile?: string | null; session?: string | null; status?: string | null; inUse?: boolean | null } | null>;
    primaryMobiles(): Promise<Set<string>>;
    poolKeyBusy(mobile: string, doc: { inUse?: boolean | null }): Promise<{ busy: boolean; reason?: string }>;
    acquireLease(mobile: string): Promise<CmsLeaseAcquire>;
    endLease(lease: CmsLeaseAcquire['lease'], teardownOk: boolean, mobile: string): Promise<void>;
    /** Build (not connect) a client on exactly this session with the mobile's tg-config profile, retries off. */
    createClient(mobile: string, poolSession: string): Promise<PoolAuthClient>;
}

const masked = (mobile: string): string => `••${String(mobile).slice(-4)}`;
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const date = (v: unknown): string | null => (typeof v === 'number' && v > 0 ? new Date(v * 1000).toISOString() : null);

/** First two IPv4 octets (1.2.x.x) or first two IPv6 groups; nothing else of the address. */
export function maskIp(ip: unknown): string | null {
    const s = text(ip);
    if (!s) return null;
    if (s.includes(':')) return `${s.split(':').slice(0, 2).join(':')}:…`;
    const parts = s.split('.');
    return parts.length === 4 ? `${parts[0]}.${parts[1]}.x.x` : null;
}

export function toRow(auth: Record<string, unknown>): PoolAuthorizationRow {
    return {
        current: auth.current === true,
        apiId: num(auth.apiId),
        appName: text(auth.appName),
        appVersion: text(auth.appVersion),
        deviceModel: text(auth.deviceModel),
        platform: text(auth.platform),
        systemVersion: text(auth.systemVersion),
        dateCreated: date(auth.dateCreated),
        dateActive: date(auth.dateActive),
        country: text(auth.country),
        ipPrefix: maskIp(auth.ip),
    };
}

export async function listPoolAuthorizations(input: string, deps: PoolAuthDeps): Promise<PoolAuthorizationsResult> {
    const doc = await deps.findPoolDoc(input);
    // Every later check and the device profile use the pool doc's own mobile (codex: a "+91..." input would miss the
    // main check and seed another tg-config profile).
    const mobile = typeof doc?.mobile === 'string' && doc.mobile.trim() ? doc.mobile.trim() : input;
    const m = masked(mobile);
    if (!doc) return { ok: false, mobile: m, refused: 'not_a_pool_doc' };
    if (doc.status !== 'active') return { ok: false, mobile: m, refused: `status_${doc.status ?? 'missing'}` };
    if (doc.inUse === true) return { ok: false, mobile: m, refused: 'in_use' };
    const poolSession = typeof doc.session === 'string' ? doc.session.trim() : '';
    if (!poolSession) return { ok: false, mobile: m, refused: 'no_pool_session' };
    if ((await deps.primaryMobiles()).has(mobile)) return { ok: false, mobile: m, refused: 'is_main' };
    const use = await deps.poolKeyBusy(mobile, doc);
    if (use.busy) return { ok: false, mobile: m, refused: `busy_${use.reason ?? 'unknown'}` };
    const lease = await deps.acquireLease(mobile);
    if (!lease.ok) return { ok: false, mobile: m, refused: `lease_${lease.reason ?? 'unknown'}` };

    let client: PoolAuthClient | null = null;
    let teardownOk = true;
    const leaseLost = (): boolean => lease.lease?.lost === true;
    try {
        client = await deps.createClient(mobile, poolSession);
        const built = client;
        // Registered before connect, so a lost lease stops a connect still in progress.
        lease.lease?.onLost?.(() => { void built.destroy().catch(() => undefined); });
        if (leaseLost()) return { ok: false, mobile: m, error: 'cms lease lost before connect' };
        await client.connect();
        if (leaseLost()) return { ok: false, mobile: m, error: 'cms lease lost after connect' };
        const result = await client.getAuthorizations();
        return { ok: true, mobile: m, sessions: (result?.authorizations ?? []).map(toRow) };
    } catch (error) {
        return { ok: false, mobile: m, error: error instanceof Error ? error.message : String(error) };
    } finally {
        if (client) {
            try { await client.destroy(); } catch { teardownOk = false; }
        }
        await deps.endLease(lease.lease, teardownOk, mobile);
    }
}
