/**
 * Retire guard: one rule for every path that can retire a pool account (buffer / promote) after a
 * Telegram session error.
 *
 * A mobile has several sessions. The pool doc's `session` is the key the live tg-aut / promote process
 * runs on. `users.session` is a CMS backup (rotation keeps it distinct on purpose). AUTH_KEY_UNREGISTERED,
 * SESSION_REVOKED and friends say that ONE session is dead, not the account. Measured 2026-11-30: 55
 * accounts retired since 11-20 after a dead users session while their pool session was live; 6 of them
 * sent 807 promotions after the mark.
 *
 * Rule: a session-scoped error retires a pool doc ONLY when the failed session is that pool doc's own
 * session (same auth key). Any other session: expire only the users docs holding that session. An unknown
 * failed session retires nothing in the pool (fail closed). Account-wide errors (ban, deactivated, frozen)
 * and non-error reasons (cutover, foreign 2FA, operator) keep the old behaviour.
 */
import { StringSession } from 'telegram/sessions';
import { connectionManager } from '../Telegram/utils/connection-manager';

/** Whole-token match (letters, digits, '_' are word chars). Same rule as utils/isPermanentError, kept local so a
 * mocked isPermanentError never disables the guard. */
export function containsToken(text: string, token: string): boolean {
    const hay = text.toUpperCase();
    const needle = token.toUpperCase();
    const word = (c: string | undefined) => !!c && /[A-Z0-9_]/.test(c);
    let from = 0;
    for (;;) {
        const i = hay.indexOf(needle, from);
        if (i === -1) return false;
        if (!word(hay[i - 1]) && !word(hay[i + needle.length])) return true;
        from = i + 1;
    }
}

/** Errors that kill one auth key only. The same account can be live on its other sessions. */
export const SESSION_SCOPED_ERRORS = [
    'AUTH_KEY_UNREGISTERED',
    'SESSION_REVOKED',
    'SESSION_EXPIRED',
    'AUTH_KEY_DUPLICATED',
    'AUTH_KEY_INVALID',
] as const;

/** Errors true for the whole account, whatever session saw them. They win over a session-scoped token. */
export const ACCOUNT_WIDE_ERRORS = [
    'USER_DEACTIVATED',
    'USER_DEACTIVATED_BAN',
    'PHONE_NUMBER_BANNED',
    'PHONE_NUMBER_INVALID',
    'FROZEN_METHOD_INVALID',
    'FROZEN_PARTICIPANT_MISSING',
] as const;

/** True when `reason` names an account-wide error (ban, deactivated, frozen). */
export function isAccountWideReason(reason: string | null | undefined): boolean {
    return typeof reason === 'string' && ACCOUNT_WIDE_ERRORS.some((t) => containsToken(reason, t));
}

/** True when `reason` names a session-scoped error and no account-wide one. */
export function isSessionScopedReason(reason: string | null | undefined): boolean {
    if (typeof reason !== 'string' || !reason) return false;
    if (ACCOUNT_WIDE_ERRORS.some((t) => containsToken(reason, t))) return false;
    return SESSION_SCOPED_ERRORS.some((t) => containsToken(reason, t));
}

/**
 * Auth-key identity of a session string (`key:authKeyHex`), or the trimmed string when it does not parse.
 * The constructor decodes the key bytes into `_key`; `authKey` is only set by the async load(), so it is always
 * empty here (yal-a0 re-review 2026-11-30). DC and server address are not part of the identity: one auth key is
 * one Telegram authorization, whatever address string carries it.
 */
export function sessionKey(session: string | null | undefined): string | null {
    const s = typeof session === 'string' ? session.trim() : '';
    if (!s) return null;
    try {
        const parsed = new StringSession(s) as StringSession & { _key?: Buffer };
        const key = parsed._key ?? parsed.authKey?.getKey();
        if (key && key.length) return `key:${Buffer.from(key).toString('hex')}`;
    } catch {
        // Not a StringSession: compare the raw string.
    }
    return `raw:${s}`;
}

export function sameSessionKey(a: string | null | undefined, b: string | null | undefined): boolean {
    const ka = sessionKey(a);
    return ka !== null && ka === sessionKey(b);
}

/**
 * What the caller knows about the failure. `failedSession` = the session string that failed.
 * `operator` = an explicit operator request (HTTP markAsInactive): not a session verdict, never refused.
 */
export interface RetireEvidence {
    failedSession?: string | null;
    operator?: boolean;
    /**
     * The caller's own account-level verdict for a reason that carries no Telegram error token (foreign 2FA, a main the
     * rescue pass already found retired). Never overrides a session-scoped token.
     */
    accountWide?: boolean;
}

export type RetireDecision =
    | { allow: true; why: 'not_session_scoped' | 'operator' | 'account_wide_verdict' | 'no_pool_session' | 'pool_session_failed' }
    | { allow: false; why: 'failed_session_unknown' | 'failed_session_not_pool' | 'reason_unscoped' | 'auth_key_duplicated' };

/**
 * AUTH_KEY_DUPLICATED (hotfix 2026-11-30): two connections used one key at once. From CMS that is a collision (CMS's own
 * second connect, or CMS next to tg-aut / promote), never proof the account or the pool key is dead. It retires
 * nothing: no pool doc, no users doc. An account-wide token in the same reason still wins; an operator still decides.
 */
export function isDuplicateKeyCollision(reason: string | null | undefined): boolean {
    return typeof reason === 'string' && containsToken(reason, 'AUTH_KEY_DUPLICATED') && !isAccountWideReason(reason);
}

/**
 * The one decision every retire path asks.
 * - operator: allow. Account-wide token (ban, deactivated, frozen): allow.
 * - session-scoped token: allow only when the failed session is the pool session.
 * - no token at all ("Client retired", "Permanent error during enrollment", "User deleted"): the reason says nothing
 *   about the account. Allow only with an explicit account-level verdict (`accountWide`) or when the failed session is
 *   the pool session; otherwise refuse (2026-11-30 audit: token-free reasons bypassed the guard).
 */
export function decidePoolRetire(input: {
    reason: string | null | undefined;
    poolSession: string | null | undefined;
    evidence?: RetireEvidence | null;
}): RetireDecision {
    if (input.evidence?.operator) return { allow: true, why: 'operator' };
    if (isAccountWideReason(input.reason)) return { allow: true, why: 'not_session_scoped' };
    if (isDuplicateKeyCollision(input.reason)) return { allow: false, why: 'auth_key_duplicated' };
    const scoped = isSessionScopedReason(input.reason);
    if (!scoped && input.evidence?.accountWide) return { allow: true, why: 'account_wide_verdict' };
    // A pool doc without a session string has no key a process could run on: nothing to protect.
    if (!sessionKey(input.poolSession)) return { allow: true, why: 'no_pool_session' };
    const failed = input.evidence?.failedSession;
    if (!scoped) {
        return sessionKey(failed) && sameSessionKey(failed, input.poolSession)
            ? { allow: true, why: 'pool_session_failed' }
            : { allow: false, why: 'reason_unscoped' };
    }
    if (!sessionKey(failed)) return { allow: false, why: 'failed_session_unknown' };
    return sameSessionKey(failed, input.poolSession)
        ? { allow: true, why: 'pool_session_failed' }
        : { allow: false, why: 'failed_session_not_pool' };
}

/** Property a thrown error carries to name the session that failed (rotateSession, heal). */
const FAILED_SESSION = 'retireFailedSession';

/** Tag `error` with the session that produced it. Returns the same error. Non-objects are wrapped in an Error. */
export function withFailedSession<E>(error: E, session: string | null | undefined): E {
    if (!session) return error;
    const target = (error !== null && typeof error === 'object') ? error : new Error(String(error));
    try {
        Object.defineProperty(target, FAILED_SESSION, { value: session, enumerable: false, configurable: true, writable: true });
    } catch { /* frozen object: no evidence, the guard fails closed */ }
    return target as E;
}

/** The session a thrown error was tagged with, or undefined. */
export function failedSessionOf(error: unknown): string | undefined {
    if (error === null || typeof error !== 'object') return undefined;
    const value = (error as Record<string, unknown>)[FAILED_SESSION];
    return typeof value === 'string' && value ? value : undefined;
}

/** Evidence from a thrown error: `{ failedSession }` when tagged, else undefined (the caller's fallback applies). */
export function evidenceFromError(error: unknown): RetireEvidence | undefined {
    const failedSession = failedSessionOf(error);
    return failedSession ? { failedSession } : undefined;
}

/** Greppable log line for a refused retirement. Mobile is masked by the caller. */
export function retireGuardLine(path: string, maskedMobile: string, pool: string, decision: RetireDecision): string {
    return `retire-guard kind=${decision.allow ? 'allowed' : 'refused'} why=${decision.why} pool=${pool} path=${path} mobile=${maskedMobile}`;
}

/**
 * Evidence for a retire decision: the caller's, else the session the last default connect for this mobile used
 * (connection manager, 30 min), else the caller's object as given (no failed session = unknown = fail closed).
 * With `reason`: the fallback applies only to a session-scoped reason.
 */
export function retireEvidenceFor(mobile: string, evidence?: RetireEvidence, reason?: string | null): RetireEvidence | undefined {
    if (evidence && (evidence.operator || evidence.failedSession || evidence.accountWide)) return evidence;
    // The fallback names the session of a session-scoped error only. A token-free reason gets explicit evidence or none.
    if (reason !== undefined && !isSessionScopedReason(reason)) return evidence;
    const lookup = (connectionManager as { lastSessionUsed?: (m: string) => { session: string } | null } | undefined)?.lastSessionUsed;
    const use = typeof lookup === 'function' ? lookup.call(connectionManager, mobile) : null;
    return use ? { ...evidence, failedSession: use.session } : evidence;
}
