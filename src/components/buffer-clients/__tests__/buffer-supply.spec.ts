/**
 * Enrolment supply rules, pure functions.
 *   - buffer (owner 2026-12-02): one fleet warming gate + one per-client doc cap.
 *   - promote: the target / engine-ceiling planner (unchanged).
 */
import {
    allocateByNeed,
    BUFFER_CLIENT_DOC_CAP,
    BUFFER_ENROL_WARMING_GATE,
    BUFFER_SUPPLY_HARD_CAP_MAX,
    bufferClientNeed,
    bufferEnrolBudget,
    computeClientSupplyTarget,
    computeFleetEnrollmentBudget,
    defaultBufferSupplyConfig,
    engineWeeklyCeiling,
} from '../buffer-supply';

describe('buffer enrolment gate + cap (owner 2026-12-02)', () => {
    it('gate is 120 warming accounts fleet-wide, cap is 25 docs per client', () => {
        expect(BUFFER_ENROL_WARMING_GATE).toBe(120);
        expect(BUFFER_CLIENT_DOC_CAP).toBe(25);
    });

    it('closed at or above the gate: no enrolment', () => {
        expect(bufferEnrolBudget(120, 10)).toBe(0);
        expect(bufferEnrolBudget(310, 10)).toBe(0);
    });

    it('open below the gate: the room left, at most the per-run maximum', () => {
        expect(bufferEnrolBudget(119, 10)).toBe(1);
        expect(bufferEnrolBudget(115, 10)).toBe(5);
        expect(bufferEnrolBudget(0, 10)).toBe(10);
    });

    it('client need = 25 - its active non-harsh docs, never negative', () => {
        expect(bufferClientNeed(0)).toBe(25);
        expect(bufferClientNeed(21)).toBe(4);
        expect(bufferClientNeed(25)).toBe(0);
        expect(bufferClientNeed(39)).toBe(0);
    });
});

describe('engineWeeklyCeiling', () => {
    it('is 85% of sensitive/run x 4 runs/day x 7 days, / 3 sensitive actions per account, floored (review 2026-11-22)', () => {
        expect(engineWeeklyCeiling(13, 4)).toBe(103); // 364 x 0.85 / 3 = 103.1
        expect(engineWeeklyCeiling(11, 4)).toBe(87);  // 308 x 0.85 / 3 = 87.3 (was 102: no headroom)
        expect(engineWeeklyCeiling(5, 4)).toBe(39);   // 140 x 0.85 / 3 = 39.7 (was 46)
    });
    it('always leaves at least 15% of the weekly sensitive slots free for retries', () => {
        for (let s = 1; s <= 20; s++) {
            expect(engineWeeklyCeiling(s, 4) * 3).toBeLessThanOrEqual(s * 4 * 7 * 0.85);
        }
    });
});

describe('computeClientSupplyTarget', () => {
    const config = defaultBufferSupplyConfig(46);

    it('sizes the target to consumption x lead time + safety margin', () => {
        // 14 swaps in 14 days = 1/day; 1 x 30 + 2 = 32.
        expect(computeClientSupplyTarget({ consumed: 14, counted: 10 }, config)).toEqual({
            ratePerDay: 1, rawTarget: 32, target: 32, cap: 37, need: 22,
        });
    });

    it('never goes below the minimum target (a client with no swaps keeps the old 10-account stock)', () => {
        const r = computeClientSupplyTarget({ consumed: 0, counted: 4 }, config);
        expect(r.target).toBe(10);
        expect(r.need).toBe(6);
    });

    it('is bounded by the max target and the cap by the hard cap', () => {
        const r = computeClientSupplyTarget({ consumed: 140, counted: 0 }, config);
        expect(r.rawTarget).toBe(302);
        expect(r.target).toBe(40);
        expect(r.cap).toBe(45);
        const tight = computeClientSupplyTarget({ consumed: 140, counted: 0 }, { ...config, maxTarget: 60, hardCap: 50 });
        expect(tight.target).toBe(60);
        expect(tight.cap).toBe(50);
        expect(tight.need).toBe(50); // need never exceeds the cap
    });

    it('needs nothing when counted supply already meets the target', () => {
        expect(computeClientSupplyTarget({ consumed: 3, counted: 15 }, config).need).toBe(0);
    });
});

describe('computeFleetEnrollmentBudget', () => {
    it('is the smallest of per-run max, rolling-7-day ceiling left and pipeline room', () => {
        expect(computeFleetEnrollmentBudget({ maxNewPerRun: 10, weeklyCeiling: 46, enrolledLast7d: 0, fleetWarming: 100, leadTimeDays: 30 }))
            .toEqual({ budget: 10, weeklyRemaining: 46, pipelineCapacity: 198, pipelineRemaining: 98 });
        expect(computeFleetEnrollmentBudget({ maxNewPerRun: 10, weeklyCeiling: 46, enrolledLast7d: 43, fleetWarming: 100, leadTimeDays: 30 }).budget).toBe(3);
        expect(computeFleetEnrollmentBudget({ maxNewPerRun: 10, weeklyCeiling: 46, enrolledLast7d: 0, fleetWarming: 195, leadTimeDays: 30 }).budget).toBe(3);
        expect(computeFleetEnrollmentBudget({ maxNewPerRun: 10, weeklyCeiling: 46, enrolledLast7d: 60, fleetWarming: 0, leadTimeDays: 30 }).budget).toBe(0);
    });
});

describe('allocateByNeed', () => {
    it('gives everyone their need when the budget is enough', () => {
        const a = allocateByNeed([{ clientId: 'a', need: 2, target: 10 }, { clientId: 'b', need: 3, target: 10 }], 10);
        expect(Object.fromEntries(a)).toEqual({ a: 2, b: 3 });
    });

    it('spreads a constrained budget by deficit share instead of list order', () => {
        // a is 100% short (10/10), b 50% (10/20), c 10% (2/20). Budget 6: a takes slots until it is
        // as short as b (5/10 = 10/20), then the tie goes to the larger remaining need (b).
        const a = allocateByNeed([
            { clientId: 'c', need: 2, target: 20 },
            { clientId: 'b', need: 10, target: 20 },
            { clientId: 'a', need: 10, target: 10 },
        ], 6);
        expect(Object.fromEntries(a)).toEqual({ a: 5, b: 1 });
        expect([...a.values()].reduce((x, y) => x + y, 0)).toBe(6);
    });

    it('allocates nothing with a zero budget or zero needs', () => {
        expect(allocateByNeed([{ clientId: 'a', need: 5, target: 10 }], 0).size).toBe(0);
        expect(allocateByNeed([{ clientId: 'a', need: 0, target: 10 }], 5).size).toBe(0);
    });
});
