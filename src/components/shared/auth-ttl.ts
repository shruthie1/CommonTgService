import { AUTH_TTL_DAYS, type AuthTtlResult } from '../Telegram/manager/auth-operations';

/** A stored 365-day result is trusted this long; after it the next connect reads the TTL again. */
export const AUTH_TTL_RECHECK_MS = 30 * 24 * 60 * 60 * 1000;

/** Additive fields on users / bufferClients / promoteClients docs. */
export interface AuthTtlFields {
    /** TTL last seen on the account: 365 after `already365` or `set`, the read value after `too_fresh` or a failure. */
    authTtlDays?: number;
    authTtlCheckedAt: Date;
}

/** True when the doc says 365 days, checked within the last 30 days: no Telegram call needed. */
export function authTtlFresh(
    doc: Record<string, unknown> | { authTtlDays?: unknown; authTtlCheckedAt?: unknown } | null | undefined,
    now: number = Date.now(),
): boolean {
    const fields = (doc ?? {}) as { authTtlDays?: unknown; authTtlCheckedAt?: unknown };
    if (Number(fields.authTtlDays) !== AUTH_TTL_DAYS) return false;
    const raw = fields.authTtlCheckedAt;
    const checked = raw instanceof Date ? raw.getTime() : typeof raw === 'string' ? Date.parse(raw) : NaN;
    return Number.isFinite(checked) && now - checked < AUTH_TTL_RECHECK_MS;
}

const maskLast4 = (mobile: string): string => `****${String(mobile ?? '').slice(-4)}`;
// Error text can carry a mobile or API credentials: first line, long digit runs masked, capped.
const cleanError = (text: string): string => text.split('\n')[0].replace(/\d{7,}/g, '#').slice(0, 160);

export function authTtlLine(mobile: string, result: AuthTtlResult): string {
    const error = result.error ? ` error=${cleanError(result.error)}` : '';
    return `[auth-ttl] mobile=${maskLast4(mobile)} before=${result.before ?? 'unknown'} outcome=${result.outcome}${error}`;
}

/**
 * One TTL call on an already-open client: logs one `[auth-ttl]` line and returns the fields to store.
 * Never throws and never retries: a failure is logged and stored, and the account is not touched otherwise.
 */
export async function applyAuthTtl(
    manager: { setAuthorizationTTL(): Promise<AuthTtlResult> },
    mobile: string,
    logger: { log(message: string): void; warn(message: string): void },
): Promise<AuthTtlFields> {
    let result: AuthTtlResult;
    try {
        result = await manager.setAuthorizationTTL();
    } catch (error) {
        result = { before: null, outcome: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
    const line = authTtlLine(mobile, result);
    if (result.outcome === 'failed') logger.warn(line);
    else logger.log(line);
    // too_fresh is not a 365 result: store the read value, so authTtlFresh stays false and the next check retries.
    const done = result.outcome === 'already365' || result.outcome === 'set';
    const authTtlDays = done ? AUTH_TTL_DAYS : result.before ?? undefined;
    return { ...(authTtlDays !== undefined ? { authTtlDays } : {}), authTtlCheckedAt: new Date() };
}
