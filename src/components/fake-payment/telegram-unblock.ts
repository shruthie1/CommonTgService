import axios from 'axios';
import { getApiKey } from '../../utils/apiKey';

/**
 * Telegram half of the tg-chats Unblock (owner 2026-12-30): contacts.Unblock on every client account of every persona
 * the user has a userData row with, through tg-aut's existing GET {repl}/unblockuser/:chatId (an unknown peer counts as
 * success there). Same reach as AppService.unblockUserAll, but the clients are matched on dbcoll = userData.profile
 * (not a substring of clientId), the calls run in parallel with a hard time limit, and the result names each client.
 *
 * Never throws: the DB unblock has already happened and stands whatever Telegram says.
 */
export const TELEGRAM_UNBLOCK_TIMEOUT_MS = 12_000;

export interface TelegramClientRef { clientId: string; dbcoll?: string; repl?: string }
export interface TelegramUnblockResult { clientId: string; ok: boolean; error?: string }
export interface TelegramUnblock {
    /** web_ chats have no Telegram account to unblock on. */
    skipped?: 'web_chat';
    clients: TelegramUnblockResult[];
    ok: string[];
    failed: string[];
    /** The clients could not be looked up: nothing was tried. */
    error?: string;
}

/** GET with the CMS api key; resolves the HTTP status and body, rejects on network trouble or the timeout. */
export type TelegramGet = (url: string, timeoutMs: number) => Promise<{ status: number; data: unknown }>;

export const defaultTelegramGet: TelegramGet = async (url, timeoutMs) => {
    const res = await axios.get(url, {
        timeout: timeoutMs,
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'x-api-key': getApiKey() },
        validateStatus: () => true,
    });
    return { status: res.status, data: res.data };
};

const norm = (s: unknown): string => (typeof s === 'string' ? s.trim().toLowerCase() : '');

/** Clients of the chat's personas (dbcoll = a row's profile), optionally only the named client ids. */
export function clientsForProfiles(clients: TelegramClientRef[], profiles: unknown[], onlyClientIds?: string[]): TelegramClientRef[] {
    const wanted = new Set(profiles.map(norm).filter(Boolean));
    const only = onlyClientIds?.length ? new Set(onlyClientIds) : null;
    return clients
        .filter((c) => c.clientId && wanted.has(norm(c.dbcoll)) && (!only || only.has(c.clientId)))
        .sort((a, b) => a.clientId.localeCompare(b.clientId));
}

function errorText(e: unknown): string {
    const msg = (e as Error)?.name === 'TimeoutError' || /timeout|aborted|canceled/i.test(String((e as Error)?.message ?? e))
        ? 'timed out'
        : 'unreachable';
    return msg;
}

/** Unblock on every client at once; each call is cut at timeoutMs, so the whole step takes at most about timeoutMs. */
export async function unblockOnClients(chatId: string, clients: TelegramClientRef[], get: TelegramGet, timeoutMs = TELEGRAM_UNBLOCK_TIMEOUT_MS): Promise<TelegramUnblock> {
    const one = async (c: TelegramClientRef): Promise<TelegramUnblockResult> => {
        const repl = typeof c.repl === 'string' ? c.repl.trim().replace(/\/+$/, '') : '';
        if (!repl) return { clientId: c.clientId, ok: false, error: 'no tg-aut address' };
        let timer: NodeJS.Timeout | undefined;
        try {
            const res = await Promise.race([
                get(`${repl}/unblockuser/${encodeURIComponent(chatId)}`, timeoutMs),
                new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), timeoutMs + 500); }),
            ]);
            const body = (res.data ?? {}) as { success?: unknown };
            if (res.status >= 200 && res.status < 300 && body.success !== false) return { clientId: c.clientId, ok: true };
            return { clientId: c.clientId, ok: false, error: `tg-aut answered ${res.status}` };
        } catch (e) {
            return { clientId: c.clientId, ok: false, error: errorText(e) };
        } finally {
            if (timer) clearTimeout(timer);
        }
    };
    const results = await Promise.all(clients.map(one));
    return {
        clients: results,
        ok: results.filter((r) => r.ok).map((r) => r.clientId),
        failed: results.filter((r) => !r.ok).map((r) => r.clientId),
    };
}
