import { findEnrolmentCandidates, runEnrolmentBatch } from '../candidate-source';

/**
 * Review 2026-10-28: users.tgId is a String, so Mongo `sort({ tgId: 1 })` is lexicographic
 * ('10' < '9'). Intent is the lowest NUMERIC tgId first (oldest accounts). The fake below sorts and
 * limits the way Mongo does on a string field, so the old query returns the wrong accounts.
 */
const USERS = [
    { mobile: 'm9', tgId: '9', session: 'S' },
    { mobile: 'm10', tgId: '10', session: 'S' },
    { mobile: 'm100', tgId: '100', session: 'S' },
    { mobile: 'm2', tgId: '2', session: 'S' },
    { mobile: 'm8000000000', tgId: '8000000000', session: 'S' },
];

function fakeUsersService() {
    return {
        executeQuery: jest.fn(async (_q: object, sort?: Record<string, 1 | -1>, limit?: number, _skip?: number, projection?: Record<string, 0 | 1>) => {
            let rows = USERS.map((u) => ({ ...u }));
            if (sort?.tgId) rows.sort((a, b) => (a.tgId < b.tgId ? -1 : a.tgId > b.tgId ? 1 : 0) * sort.tgId);
            if (limit) rows = rows.slice(0, limit);
            if (projection) rows = rows.map((u) => Object.fromEntries(Object.entries(u).filter(([k]) => projection[k] === 1)) as any);
            return rows;
        }),
    };
}

describe('findEnrolmentCandidates: numeric tgId order', () => {
    it('returns the lowest numeric tgIds first, limited', async () => {
        const us = fakeUsersService();
        const rows = await findEnrolmentCandidates(us, [], 3, '2026-07-29');
        expect(rows.map((r) => r.tgId)).toEqual(['2', '9', '10']);
    });

    it('fetches only mobile + tgId (no full user docs / sessions)', async () => {
        const us = fakeUsersService();
        const rows = await findEnrolmentCandidates(us, [], 10, '2026-07-29');
        expect(rows.every((r) => !('session' in r))).toBe(true);
        expect(rows.map((r) => r.tgId)).toEqual(['2', '9', '10', '100', '8000000000']);
    });
});

describe('runEnrolmentBatch: client-channel owners are never enrolled (owner 2026-12-07)', () => {
    const OWNER_USERS = [
        { mobile: '919000000001', tgId: '1' }, // channel owner, lowest tgId: first in line
        { mobile: '919000000002', tgId: '2' },
        { mobile: '919000000003', tgId: '3' },
    ];
    function ninUsersService() {
        return {
            executeQuery: jest.fn(async (q: { mobile?: { $nin?: string[] } }) =>
                OWNER_USERS.filter((u) => !(q.mobile?.$nin ?? []).includes(u.mobile)).map((u) => ({ ...u }))),
        };
    }
    const logger = { debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    function input(ownerExclusion: () => Promise<string[]>, enrolOne: jest.Mock) {
        return {
            label: 'promote' as const,
            logger,
            usersService: ninUsersService(),
            goodIds: [],
            needs: [{ clientId: 'c1', totalNeeded: 1, windowNeeds: [], totalActive: 0, totalNeededForCount: 1, calculationReason: 't', priority: 1 }],
            capFor: () => 10,
            maxNewPerRun: 5,
            inactiveSince: '2026-09-08',
            ownerExclusion,
            enrolOne,
        };
    }

    it('skips the owner and enrols the next candidate', async () => {
        const enrolOne = jest.fn(async () => true);
        const r = await runEnrolmentBatch(input(async () => ['919000000001', '+919000000001'], enrolOne));
        expect(enrolOne.mock.calls.map((c: any[]) => c[0].mobile)).toEqual(['919000000002']);
        expect(r.createdCount).toBe(1);
    });

    it('skips the whole run when the owner read fails (fail closed)', async () => {
        const enrolOne = jest.fn(async () => true);
        const r = await runEnrolmentBatch(input(async () => { throw new Error('mongo down'); }, enrolOne));
        expect(enrolOne).not.toHaveBeenCalled();
        expect(r).toEqual({ createdCount: 0, attemptedCount: 0, createdEntries: [] });
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('kind=owner_read_failed'), expect.any(Error));
    });
});
