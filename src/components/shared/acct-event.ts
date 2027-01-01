/**
 * `acct-event` log lines (spec: docs/slow-warmup/log-events-spec.md). One line per account event, same format on
 * both pools:
 *
 *   acct-event kind=<k> at=<ISO s> pool=<buffer|promote|-> acct=<24 hex|-> m=••••1234 result=<r> reason=<r> [fields]
 *
 * Log only: no DB read or write, no Telegram call. `emitAcctEvent` never throws and never awaits, so a call site's
 * return value, catch and finally stay as they were.
 */
import { Logger } from '../../utils/logger';
import { isFloodWaitError } from '../../utils/telegram-error-code';
import { maskMobile } from '../monitor/monitor-util';

export type AcctEventKind = 'connect' | 'step' | 'backup' | 'join' | 'lost';
export type AcctPool = 'buffer' | 'promote';
export type ConnectWhy = 'health' | 'warmup' | 'join' | 'leave' | 'backup' | 'rotate' | 'api' | 'other';

export interface AcctEventInput {
    kind: AcctEventKind;
    mobile: string | null | undefined;
    result: string;
    reason?: string | null;
    /** Given by the caller, else read from the mobile map (else `-`). */
    pool?: AcctPool | null;
    acct?: unknown;
    at?: Date;
    /** Kind fields, printed in this order after `reason`. */
    fields?: Array<[string, unknown]>;
}

/** The logger every acct-event line goes through. Tests spy on its `log`. */
export const acctEventLogger = new Logger('acct-event');

const ACCT_MAP_MAX = 5000;
const acctMap = new Map<string, { pool: AcctPool; id: string }>();

function idOf(value: unknown): string | null {
    if (value == null) return null;
    const text = typeof value === 'string' ? value : String((value as { toString?: () => string }).toString?.() ?? '');
    return /^[0-9a-f]{24}$/i.test(text) ? text.toLowerCase() : null;
}

/**
 * Remember which pool doc a mobile belongs to, from a doc a caller already read. Bounded: the oldest entry goes
 * when full. Never throws.
 */
export function rememberAcct(mobile: string | null | undefined, pool: AcctPool, id: unknown): void {
    try {
        const key = typeof mobile === 'string' ? mobile.trim() : '';
        const acct = idOf(id);
        if (!key || !acct) return;
        acctMap.delete(key);
        acctMap.set(key, { pool, id: acct });
        while (acctMap.size > ACCT_MAP_MAX) {
            const oldest = acctMap.keys().next().value;
            if (oldest === undefined) break;
            acctMap.delete(oldest);
        }
    } catch { /* logging aid only */ }
}

export function acctOf(mobile: string | null | undefined): { pool: AcctPool; id: string } | null {
    if (typeof mobile !== 'string') return null;
    return acctMap.get(mobile.trim()) ?? null;
}

export function forgetAcct(mobile: string | null | undefined): void {
    try {
        if (typeof mobile === 'string') acctMap.delete(mobile.trim());
    } catch { /* logging aid only */ }
}

/** Test aid. */
export function clearAcctMap(): void {
    acctMap.clear();
}

export function acctMapSize(): number {
    return acctMap.size;
}

/** A field value: `[A-Za-z0-9_.:-]` only, at most 64 chars, no digit run of 7+ (never a mobile). Empty is `-`. */
export function acctToken(value: unknown): string {
    if (value === null || value === undefined) return '-';
    if (value instanceof Date) return isoSeconds(value);
    const text = String(value).replace(/[^A-Za-z0-9_.:-]+/g, '_').replace(/\d{7,}/g, '#').slice(0, 64);
    return text === '' ? '-' : text;
}

/** ISO UTC to the second, or `-` for a missing or bad date. */
export function isoSeconds(value: unknown): string {
    if (value === null || value === undefined || value === '') return '-';
    const date = value instanceof Date ? value : new Date(value as string | number);
    const ms = date.getTime();
    if (!Number.isFinite(ms) || ms <= 0) return '-';
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Whole days since `value`, or `-`. */
export function ageDays(value: unknown, now: number = Date.now()): string {
    if (value === null || value === undefined || value === '') return '-';
    const ms = (value instanceof Date ? value : new Date(value as string | number)).getTime();
    if (!Number.isFinite(ms) || ms <= 0) return '-';
    return String(Math.max(0, Math.floor((now - ms) / 86_400_000)));
}

const CODE_RE = /(?:^|[^A-Za-z0-9_])([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?=$|[^A-Za-z0-9_])/;

/**
 * A short code for an error, never its text: the Telegram code (`SESSION_REVOKED`, `FLOOD_WAIT`), one of our
 * upper-case codes (`CLIENT_BUSY_OTHER_SESSION`), `TIMEOUT`, the error class name, else `error`.
 */
export function errorCodeToken(error: unknown): string {
    try {
        if (error === null || error === undefined) return '-';
        if (isFloodWaitError(error)) return 'FLOOD_WAIT';
        const rec = typeof error === 'object' ? error as Record<string, unknown> : {};
        const texts: string[] = [];
        if (typeof rec.errorMessage === 'string') texts.push(rec.errorMessage);
        if (typeof rec.message === 'string') texts.push(rec.message);
        if (typeof error === 'string') texts.push(error);
        for (const text of texts) {
            const match = CODE_RE.exec(text);
            if (!match) continue;
            const code = match[1].replace(/(?:_\d+)+$/, '');
            if (code.includes('_') && !/\d{5,}/.test(code)) return code.slice(0, 64);
        }
        if (texts.some((t) => /time ?out|timed out/i.test(t))) return 'TIMEOUT';
        const name = typeof rec.name === 'string' ? rec.name : '';
        if (/^[A-Za-z]{2,40}$/.test(name) && name !== 'Error') return name;
        return 'error';
    } catch {
        return 'error';
    }
}

export function formatAcctEvent(input: AcctEventInput): string {
    const known = acctOf(input.mobile ?? null);
    const pool = input.pool ?? known?.pool ?? null;
    const acct = idOf(input.acct) ?? (known && (!input.pool || known.pool === input.pool) ? known.id : null);
    const parts = [
        'acct-event',
        `kind=${input.kind}`,
        `at=${isoSeconds(input.at ?? new Date())}`,
        `pool=${pool ?? '-'}`,
        `acct=${acct ?? '-'}`,
        `m=${maskMobile(input.mobile) ?? '-'}`,
        `result=${acctToken(input.result)}`,
        `reason=${acctToken(input.reason)}`,
    ];
    for (const [key, value] of input.fields ?? []) parts.push(`${key}=${acctToken(value)}`);
    return parts.join(' ');
}

/** Prints one line. Never throws, never waits. */
export function emitAcctEvent(input: AcctEventInput): void {
    try {
        acctEventLogger.log(formatAcctEvent(input));
    } catch { /* a log line must never break its caller */ }
}
