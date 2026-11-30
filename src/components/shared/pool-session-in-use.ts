/**
 * Is a pool session in use by a live process right now? CMS must not open a second connection on that auth key
 * (AUTH_KEY_DUPLICATED kills the key for both sides).
 *
 * Busy when any of these holds:
 *   - the pool doc has `inUse: true` (assigned as a main);
 *   - `accountLeases` has an unexpired holder of ANY kind (`live` = tg-aut / promote TelegramManager, `parked` =
 *     parked responder), by the server clock;
 *   - the parked guard (open parked episode, parked lease) says busy;
 *   - any read fails or times out (fail closed).
 * MIRROR: tg-platform packages/tg-db/src/collections/account-leases.repository.ts (`liveHolder`: `_id` in the
 * mobile forms, `holder.kind`, `until` > $$NOW).
 */
import {
    checkParkedSession,
    describeParkedVerdict,
    parkedMobileForms,
    PARKED_GUARD_DEADLINE_MS,
    PARKED_GUARD_OP_MAX_TIME_MS,
    type ParkedGuardDb,
    type ParkedSessionVerdict,
} from '../clients/parked-session-guard';
import { LIVE_HOLDER_RECENT_EXPR } from './cms-pool-lease';

export type PoolSessionUse =
    | { busy: false }
    | { busy: true; reason: 'in_use' | 'live_lease' | 'read_error'; detail?: string }
    | { busy: true; reason: 'parked'; detail?: string; parked: ParkedSessionVerdict };

export async function checkPoolSessionInUse(
    db: ParkedGuardDb | null | undefined,
    mobile: string,
    poolDoc: { inUse?: boolean | null } | null | undefined,
): Promise<PoolSessionUse> {
    if (poolDoc?.inUse === true) return { busy: true, reason: 'in_use' };
    const forms = parkedMobileForms(mobile);
    if (!db || typeof db.collection !== 'function' || forms.length === 0) {
        // The parked guard owns these verdicts (guard_unavailable / read_error): always busy.
        const parked = await checkParkedSession(db, mobile);
        return parked.busy
            ? { busy: true, reason: 'parked', detail: describeParkedVerdict(parked), parked }
            : { busy: true, reason: 'read_error', detail: 'no db handle' };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const lease = await Promise.race([
            db.collection('accountLeases').findOne(
                // Unexpired holder of any kind, or a `live` holder renewed in the last 30 min (cms-pool-lease).
                { _id: { $in: forms }, holder: { $ne: null }, $expr: { $or: [{ $gt: ['$until', '$$NOW'] }, LIVE_HOLDER_RECENT_EXPR] } },
                { projection: { 'holder.kind': 1 }, maxTimeMS: PARKED_GUARD_OP_MAX_TIME_MS },
            ),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('lease read timed out')), PARKED_GUARD_DEADLINE_MS);
                (timer as { unref?: () => void }).unref?.();
            }),
        ]);
        if (lease) {
            const kind = (lease as { holder?: { kind?: string } }).holder?.kind ?? 'unknown';
            return { busy: true, reason: 'live_lease', detail: `holder=${kind}` };
        }
    } catch (error) {
        return { busy: true, reason: 'read_error', detail: error instanceof Error ? error.message : String(error) };
    } finally {
        clearTimeout(timer);
    }
    const parked = await checkParkedSession(db, mobile);
    if (parked.busy) return { busy: true, reason: 'parked', detail: describeParkedVerdict(parked), parked };
    return { busy: false };
}
