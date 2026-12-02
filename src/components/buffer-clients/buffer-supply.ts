/**
 * Enrolment supply rules. Pure functions only (no I/O) so every rule is unit-testable.
 *
 * Buffer (owner 2026-12-02): one fleet gate and one per-client cap.
 *   - bufferEnrolBudget: enrol only while fewer than BUFFER_ENROL_WARMING_GATE accounts warm.
 *   - bufferClientNeed: each client holds at most BUFFER_CLIENT_DOC_CAP active non-harsh docs.
 *   - allocateByNeed shares the run's slots by need.
 *
 * Promote: computeClientSupplyTarget + computeFleetEnrollmentBudget (target sized from demand,
 * bounded by the warmup engine ceiling). Unchanged; only promote uses them.
 */

import { BUFFER_PROFILE } from '../shared/onboarding/pool-profile';

// ---------------------------------------------------------------------------
// Buffer
// ---------------------------------------------------------------------------

/**
 * Fleet gate: no buffer enrolment while this many accounts (active, assigned, not ready or
 * session_rotated) are warming. Joins limit graduations (about 3 a day on one lane, sim 2026-12-02),
 * so a bigger pipeline only waits longer in growing.
 */
export const BUFFER_ENROL_WARMING_GATE = 120;

/**
 * Per-client cap: active docs that are not harsh, the main and warming accounts included.
 * Harsh docs are left out only because harsh retirement is parked for now (owner 2026-12-02);
 * once harsh accounts are retired they leave the active count by themselves.
 */
export const BUFFER_CLIENT_DOC_CAP = BUFFER_PROFILE.legacyHealthyCap;

/** Enrolments allowed this run: the room left under the gate, at most the per-run maximum. */
export function bufferEnrolBudget(fleetWarming: number, maxNewPerRun: number): number {
    return Math.max(0, Math.min(Math.floor(maxNewPerRun), BUFFER_ENROL_WARMING_GATE - Math.max(0, fleetWarming)));
}

/** New docs a client may still take: cap minus its active non-harsh docs. */
export function bufferClientNeed(held: number): number {
    return Math.max(0, BUFFER_CLIENT_DOC_CAP - Math.max(0, held));
}

// ---------------------------------------------------------------------------
// Promote planner
// ---------------------------------------------------------------------------

/**
 * Warmup engine ceiling (accounts that can START warmup per week without changing any warmup cap):
 * 85% of the weekly sensitive-step capacity (MAX_SENSITIVE_ACTIONS_PER_CYCLE x WARMUP_RUNS_PER_DAY
 * (4) x 7 days) / sensitive actions per account (set_2fa, remove_external_login_sessions,
 * update_username = 3). The 15% headroom absorbs failed and retried sensitive steps, so a week of
 * failures does not pile up a backlog. Config can only lower it.
 * Demand (2026-11-21): ~10 mains/day consumed and ~27% of enrolled accounts retire before ready,
 * so ceil(10 x 7 / 0.73) = 96/week must start.
 * History: 5/run gave 5 x 4 x 7 / 3 = 46/week (too low); 11/run gave 102/week with 306 of 308 steps
 * used (no headroom, review 2026-11-22). Now 13/run: capacity 364, ceiling floor(364 x 0.85 / 3)
 * = 103/week (>= 96), using 309 of 364 steps (85%).
 */
export const SENSITIVE_ACTIONS_PER_ACCOUNT = 3;
export const ENGINE_SENSITIVE_HEADROOM_PCT = 85;
export function engineWeeklyCeiling(maxSensitivePerRun: number, runsPerDay: number): number {
    return Math.floor((maxSensitivePerRun * runsPerDay * 7 * ENGINE_SENSITIVE_HEADROOM_PCT) / (SENSITIVE_ACTIONS_PER_ACCOUNT * 100));
}

export interface BufferSupplyConfig {
    consumptionWindowDays: number;
    leadTimeDays: number;
    safetyMargin: number;
    minTarget: number;
    maxTarget: number;
    capHeadroom: number;
    hardCap: number;
    fleetWeeklyCeiling: number;
}

/** Absolute upper bound on any client's cap, whatever the config says. */
export const BUFFER_SUPPLY_HARD_CAP_MAX = 60;

export function defaultBufferSupplyConfig(engineCeiling: number): BufferSupplyConfig {
    return {
        consumptionWindowDays: 14,
        leadTimeDays: 30,
        safetyMargin: 2,
        minTarget: 10,
        maxTarget: 40,
        capHeadroom: 5,
        hardCap: 50,
        fleetWeeklyCeiling: engineCeiling,
    };
}

// ---------------------------------------------------------------------------
// Per-client target
// ---------------------------------------------------------------------------

export interface ClientSupplyInput {
    /** Buffer accounts of this client swapped out (lastUsed) inside the consumption window. */
    consumed: number;
    /** Accounts counted toward supply by the caller (promote: healthy for its cap). */
    counted: number;
}

export interface ClientSupplyTarget {
    ratePerDay: number;
    rawTarget: number;
    target: number;
    cap: number;
    need: number;
}

/**
 * target = ceil(swaps/day x lead time) + safety margin, clamped to [minTarget, maxTarget];
 * cap = min(hardCap, target + headroom); need = max(0, min(target, cap) - counted).
 */
export function computeClientSupplyTarget(input: ClientSupplyInput, config: BufferSupplyConfig): ClientSupplyTarget {
    const consumed = Math.max(0, Math.floor(input.consumed || 0));
    const counted = Math.max(0, Math.floor(input.counted || 0));
    const ratePerDay = consumed / config.consumptionWindowDays;
    const rawTarget = Math.ceil(ratePerDay * config.leadTimeDays) + config.safetyMargin;
    const target = Math.min(config.maxTarget, Math.max(config.minTarget, rawTarget));
    const cap = Math.min(config.hardCap, BUFFER_SUPPLY_HARD_CAP_MAX, target + config.capHeadroom);
    const need = Math.max(0, Math.min(target, cap) - counted);
    return { ratePerDay, rawTarget, target, cap, need };
}

// ---------------------------------------------------------------------------
// Fleet budget + distribution
// ---------------------------------------------------------------------------

export interface FleetBudgetInput {
    maxNewPerRun: number;
    weeklyCeiling: number;
    /** bufferClients enrolled (enrolledAt) in the trailing 7 days, any status. */
    enrolledLast7d: number;
    /** Active, assigned, non-terminal buffer accounts fleet-wide. */
    fleetWarming: number;
    leadTimeDays: number;
}

export interface FleetBudget {
    budget: number;
    weeklyRemaining: number;
    pipelineCapacity: number;
    pipelineRemaining: number;
}

/**
 * Enrolments allowed this run: the per-run maximum, the rolling-7-day engine ceiling, and the
 * pipeline the engine can carry (ceiling x lead weeks), whichever is smallest.
 */
export function computeFleetEnrollmentBudget(input: FleetBudgetInput): FleetBudget {
    const weeklyRemaining = Math.max(0, input.weeklyCeiling - Math.max(0, input.enrolledLast7d));
    const pipelineCapacity = Math.ceil((input.weeklyCeiling * input.leadTimeDays) / 7);
    const pipelineRemaining = Math.max(0, pipelineCapacity - Math.max(0, input.fleetWarming));
    const budget = Math.max(0, Math.min(input.maxNewPerRun, weeklyRemaining, pipelineRemaining));
    return { budget, weeklyRemaining, pipelineCapacity, pipelineRemaining };
}

export interface NeedEntry {
    clientId: string;
    need: number;
    target: number;
}

/**
 * Hands out `budget` slots one at a time to the client with the largest remaining deficit as a
 * share of its target (then the larger remaining need, then clientId), so a constrained budget is
 * spread by need instead of filling the first client in list order.
 */
export function allocateByNeed(entries: NeedEntry[], budget: number): Map<string, number> {
    const allocation = new Map<string, number>();
    const remaining = entries
        .filter((e) => e.need > 0)
        .map((e) => ({ clientId: e.clientId, left: e.need, target: Math.max(1, e.target) }));
    let slots = Math.max(0, Math.floor(budget));
    while (slots > 0) {
        let best: (typeof remaining)[number] | null = null;
        for (const entry of remaining) {
            if (entry.left <= 0) continue;
            if (!best) { best = entry; continue; }
            const a = entry.left / entry.target;
            const b = best.left / best.target;
            if (a > b || (a === b && (entry.left > best.left || (entry.left === best.left && entry.clientId < best.clientId)))) {
                best = entry;
            }
        }
        if (!best) break;
        best.left -= 1;
        allocation.set(best.clientId, (allocation.get(best.clientId) || 0) + 1);
        slots -= 1;
    }
    return allocation;
}
