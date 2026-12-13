import { FloodWaitError } from 'telegram/errors';
import { sleep } from 'telegram/Helpers';

/** Honor Telegram's wait, retry once;
 * the caller logs and isolates a second failure using its existing field policy. */
export async function retryStatsRequest<T>(fetch: () => Promise<T>): Promise<T> {
    try {
        return await fetch();
    } catch (error) {
        const e = error as { seconds?: number; errorMessage?: string; message?: string };
        const text = `${e?.errorMessage ?? ''} ${e?.message ?? ''}`;
        const match = /\bFLOOD_(?:PREMIUM_)?WAIT_(\d+)\b/.exec(text);
        const seconds = match ? Number(match[1]) : error instanceof FloodWaitError ? e.seconds : undefined;
        if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) throw error;
        await sleep(seconds * 1000);
        return fetch();
    }
}
