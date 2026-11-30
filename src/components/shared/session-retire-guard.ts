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
function containsToken(text: string, token: string): boolean {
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

/** True when `reason` names a session-scoped error and no account-wide one. */
export function isSessionScopedReason(reason: string | null | undefined): boolean {
    if (typeof reason !== 'string' || !reason) return false;
    if (ACCOUNT_WIDE_ERRORS.some((t) => containsToken(reason, t))) return false;
    return SESSION_SCOPED_ERRORS.some((t) => containsToken(reason, t));
}

/** Auth-key identity of a session string (`dc:authKeyHex`), or the trimmed string when it does not parse. */
export function sessionKey(session: string | null | undefined): string | null {
    const s = typeof session === 'string' ? session.trim() : '';
    if (!s) return null;
    try {
        const parsed = new StringSession(s);
        const key = parsed.authKey?.getKey();
        if (key && key.length) return `${parsed.dcId}:${Buffer.from(key).toString('hex')}`;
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
}

export type RetireDecision =
    | { allow: true; why: 'not_session_scoped' | 'operator' | 'no_pool_session' | 'pool_session_failed' }
    | { allow: false; why: 'failed_session_unknown' | 'failed_session_not_pool' };

/** The one decision every retire path asks. */
export function decidePoolRetire(input: {
    reason: string | null | undefined;
    poolSession: string | null | undefined;
    evidence?: RetireEvidence | null;
}): RetireDecision {
    if (input.evidence?.operator) return { allow: true, why: 'operator' };
    if (!isSessionScopedReason(input.reason)) return { allow: true, why: 'not_session_scoped' };
    // A pool doc without a session string has no key a process could run on: nothing to protect.
    if (!sessionKey(input.poolSession)) return { allow: true, why: 'no_pool_session' };
    const failed = input.evidence?.failedSession;
    if (!sessionKey(failed)) return { allow: false, why: 'failed_session_unknown' };
    return sameSessionKey(failed, input.poolSession)
        ? { allow: true, why: 'pool_session_failed' }
        : { allow: false, why: 'failed_session_not_pool' };
}

/** Greppable log line for a refused retirement. Mobile is masked by the caller. */
export function retireGuardLine(path: string, maskedMobile: string, pool: string, decision: RetireDecision): string {
    return `retire-guard kind=${decision.allow ? 'allowed' : 'refused'} why=${decision.why} pool=${pool} path=${path} mobile=${maskedMobile}`;
}

/**
 * Evidence for a retire decision: the caller's, else the session the last default connect for this mobile used
 * (connection manager, 30 min), else the caller's object as given (no failed session = unknown = fail closed).
 */
export function retireEvidenceFor(mobile: string, evidence?: RetireEvidence): RetireEvidence | undefined {
    if (evidence && (evidence.operator || evidence.failedSession)) return evidence;
    const lookup = (connectionManager as { lastSessionUsed?: (m: string) => { session: string } | null } | undefined)?.lastSessionUsed;
    const use = typeof lookup === 'function' ? lookup.call(connectionManager, mobile) : null;
    return use ? { ...evidence, failedSession: use.session } : evidence;
}
