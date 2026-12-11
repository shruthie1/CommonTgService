/**
 * Buffer-pick seasoning (owner 2026-12-11, backtest of 284 tenures 2026-11-10..12-11): a main whose session was rotated
 * less than 3 days before the swap stayed clean for 24 h far less often (13-16% vs ~40%). A swap probes seasoned buffers
 * first and takes a fresh one only when no seasoned candidate passes.
 *
 * sessionRotatedAt missing (or unreadable) counts as SEASONED: every swap candidate is warmupPhase session_rotated, and
 * a session_rotated row without the stamp is a pre-2026-08-15 legacy row (the old return path nulled it; the backfill
 * used lastUsed, i.e. an old date). Measured 2026-12-11: 0 of the session_rotated buffer rows lack the stamp.
 */
export const SEASONED_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

export interface SeasoningRow {
  sessionRotatedAt?: Date | string | null;
}

/** Hours since sessionRotatedAt (whole hours), or null when the stamp is missing or unreadable. */
export function rotatedAgeHours(row: SeasoningRow | null | undefined, nowMs: number): number | null {
  const raw = row?.sessionRotatedAt;
  if (!raw) return null;
  const at = new Date(raw).getTime();
  return Number.isFinite(at) ? Math.floor((nowMs - at) / (60 * 60 * 1000)) : null;
}

export function isSeasoned(row: SeasoningRow | null | undefined, nowMs: number): boolean {
  const raw = row?.sessionRotatedAt;
  if (!raw) return true;
  const at = new Date(raw).getTime();
  return !Number.isFinite(at) || nowMs - at >= SEASONED_AFTER_MS;
}

/**
 * Stable partition: seasoned rows first, then fresh rows, each group in its incoming order.
 * `seasonedCount` is also the index of the first fresh row.
 */
export function orderBySeasoning<T extends SeasoningRow>(candidates: readonly T[], nowMs: number): { ordered: T[]; seasonedCount: number } {
  const seasoned: T[] = [];
  const fresh: T[] = [];
  for (const row of candidates ?? []) (isSeasoned(row, nowMs) ? seasoned : fresh).push(row);
  return { ordered: [...seasoned, ...fresh], seasonedCount: seasoned.length };
}

/** One measurement line per pick. Mobile: last 4 only. */
export function bufferPickLogLine(fields: {
  clientId: string;
  tier: string;
  mobile: string;
  picked: SeasoningRow | null | undefined;
  nowMs: number;
  candidates: number;
  seasonedCandidates: number;
  probes: number;
}): string {
  const age = rotatedAgeHours(fields.picked, fields.nowMs);
  return [
    'buffer-pick',
    `client=${fields.clientId}`,
    `tier=${fields.tier}`,
    `picked=${String(fields.mobile ?? '').slice(-4)}`,
    `seasoned=${isSeasoned(fields.picked, fields.nowMs)}`,
    `rotatedAgeH=${age ?? 'na'}`,
    `candidates=${fields.candidates}`,
    `seasonedCandidates=${fields.seasonedCandidates}`,
    `probes=${fields.probes}`,
  ].join(' ');
}
