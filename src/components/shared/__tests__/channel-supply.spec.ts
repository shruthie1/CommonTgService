import {
    CHANNEL_SUPPLY,
    formatSupplyLine,
    isLowTryDoc,
    isStrongIdleDoc,
    joinHealthSkipReason,
    lowTryDeliveredCount,
    readJoinHealthSkips,
    supplyNeed,
} from '../channel-supply';

const DAY = 24 * 60 * 60 * 1000;
// Anchor of tg-platform's decayed v2 counters (tg-core experiment-arm V2_ANCHOR_MS).
const ANCHOR = Date.UTC(2026, 10, 1);

describe('channel supply rules', () => {
    describe('lowTryDeliveredCount (MIRROR of tg-platform dmDeliveredCount)', () => {
        it('is the max of outcomes.attempted, v2.n2 and the decayed v2.dl', () => {
            expect(lowTryDeliveredCount({ outcomes: { attempted: 3 }, v2: { n2: 4, dl: 1 } }, ANCHOR)).toBe(4);
            expect(lowTryDeliveredCount({ outcomes: { attempted: 7 } }, ANCHOR)).toBe(7);
        });

        it('decays v2.dl with a 7-day half-life from the fixed anchor', () => {
            // 8 anchored units, one half-life later = 4 deliveries.
            expect(lowTryDeliveredCount({ v2: { dl: 8 } }, ANCHOR + 7 * DAY)).toBeCloseTo(4, 6);
        });

        it('ignores wrong-typed and negative values', () => {
            expect(lowTryDeliveredCount({ outcomes: { attempted: '50' as any }, v2: { n2: -3, dl: null as any } }, ANCHOR)).toBe(0);
        });
    });

    describe('isLowTryDoc', () => {
        it('a channel with no channelIntelligence doc is untried', () => {
            expect(isLowTryDoc(null, ANCHOR)).toBe(true);
            expect(isLowTryDoc(undefined, ANCHOR)).toBe(true);
        });

        it('fewer than 5 delivered sends is low-try; 5 or more is not', () => {
            expect(isLowTryDoc({ outcomes: { attempted: 4 } }, ANCHOR)).toBe(true);
            expect(isLowTryDoc({ outcomes: { attempted: 5 } }, ANCHOR)).toBe(false);
            expect(isLowTryDoc({ v2: { n2: 5 } }, ANCHOR)).toBe(false);
        });

        it('a channel tg-platform excludes (blocked, error streak, delete-heavy) is never low-try supply', () => {
            expect(isLowTryDoc({ safety: { status: 'blocked' } }, ANCHOR)).toBe(false);
            expect(isLowTryDoc({ safety: { consecutiveErrors: 3 } }, ANCHOR)).toBe(false);
        });

        it('F5: a channel the picker removed from the explore lane (v2.hb >= 3) is not low-try supply', () => {
            expect(isLowTryDoc({ outcomes: { attempted: 4 }, v2: { hb: 3 } }, ANCHOR)).toBe(false);
            expect(isLowTryDoc({ outcomes: { attempted: 4 }, v2: { hb: 2 } }, ANCHOR)).toBe(true);
            expect(isLowTryDoc({ v2: { hb: '3' as any } }, ANCHOR)).toBe(true); // strict number, like the picker
        });

        it('exclusion reads counters like the join query ($convert to double): numeric strings and booleans count', () => {
            expect(isLowTryDoc({ outcomes: { attempted: 1 }, safety: { consecutiveErrors: '3' } }, ANCHOR)).toBe(false);
            expect(isLowTryDoc({ outcomes: { attempted: '10' as any, deleted: '5' as any } }, ANCHOR)).toBe(false);
        });
    });

    describe('isStrongIdleDoc', () => {
        const now = Date.UTC(2026, 10, 29);
        const strong = { outcomes: { attempted: 30 }, DMs: { credited: 3 }, timestamps: { lastPromotionAtMs: now - 4 * DAY } };

        it('credited DMs >= 10% of >= 30 resolved sends, not promoted in 3 days', () => {
            expect(isStrongIdleDoc(strong, now)).toBe(true);
        });

        it('needs 30 resolved sends', () => {
            expect(isStrongIdleDoc({ ...strong, outcomes: { attempted: 29 } }, now)).toBe(false);
        });

        it('needs a 10% credited rate', () => {
            expect(isStrongIdleDoc({ ...strong, DMs: { credited: 2 } }, now)).toBe(false);
        });

        it('a channel promoted within 3 days is in use, not idle', () => {
            expect(isStrongIdleDoc({ ...strong, timestamps: { lastPromotionAtMs: now - 2 * DAY } }, now)).toBe(false);
        });

        it('a blocked channel is never a rejoin target', () => {
            expect(isStrongIdleDoc({ ...strong, safety: { status: 'blocked' } }, now)).toBe(false);
        });

        it('F5: an explore-exited channel is never a rejoin target', () => {
            expect(isStrongIdleDoc({ ...strong, v2: { hb: 3 } }, now)).toBe(false);
        });

        it('no doc is not strong', () => {
            expect(isStrongIdleDoc(null, now)).toBe(false);
        });
    });

    describe('supplyNeed', () => {
        it('tops the pool up to the target when below the minimum', () => {
            expect(supplyNeed({ lowTry: 3, remainingToday: 25, chatCount: 300 })).toEqual({ need: 17, reason: null });
        });

        it('a pool with the minimum of low-try channels is stocked', () => {
            expect(supplyNeed({ lowTry: CHANNEL_SUPPLY.MIN_LOW_TRY, remainingToday: 25, chatCount: 300 })).toEqual({ need: 0, reason: 'stocked' });
        });

        it('stays inside the daily join cap', () => {
            expect(supplyNeed({ lowTry: 0, remainingToday: 4, chatCount: 300 })).toEqual({ need: 4, reason: null });
            expect(supplyNeed({ lowTry: 0, remainingToday: 0, chatCount: 300 })).toEqual({ need: 0, reason: 'daily_cap' });
        });

        it('stays under the Telegram channel ceiling', () => {
            expect(supplyNeed({ lowTry: 0, remainingToday: 25, chatCount: 485 })).toEqual({ need: 5, reason: null });
            expect(supplyNeed({ lowTry: 0, remainingToday: 25, chatCount: 495 })).toEqual({ need: 0, reason: 'chat_ceiling' });
        });
    });

    describe('joinHealthSkipReason (MIRROR of tg-platform promoteSpamSkipReason)', () => {
        const now = Date.UTC(2026, 10, 29);

        it('no verdict joins', () => {
            expect(joinHealthSkipReason(undefined, now)).toBeNull();
        });

        it('harsh within 30 days of the last verdict does not join', () => {
            expect(joinHealthSkipReason({ spamStatus: 'harsh', verdictAt: new Date(now - 10 * DAY) }, now)).toBe('harsh');
        });

        it('harsh rest counts from verdictAt, then spamCheckedAt', () => {
            expect(joinHealthSkipReason({ spamStatus: 'harsh', verdictAt: new Date(now - 31 * DAY), spamCheckedAt: new Date(now - 1 * DAY) }, now)).toBeNull();
            expect(joinHealthSkipReason({ spamStatus: 'harsh', spamCheckedAt: new Date(now - 1 * DAY) }, now)).toBe('harsh');
        });

        it('a limit in the future does not join; an expired limit does', () => {
            expect(joinHealthSkipReason({ spamStatus: 'limited', limitedUntil: new Date(now + DAY) }, now)).toBe('limited');
            expect(joinHealthSkipReason({ spamStatus: 'limited', limitedUntil: new Date(now - DAY) }, now)).toBeNull();
        });
    });

    describe('readJoinHealthSkips', () => {
        const now = Date.UTC(2026, 10, 29);

        it('reads accountHealth by canonical and +prefixed _id and returns only mobiles that must not join', async () => {
            const find = jest.fn(() => ({
                toArray: async () => [
                    { _id: '+911111', spamStatus: 'limited', limitedUntil: new Date(now + DAY) },
                    { _id: '912222', spamStatus: 'free', verdictAt: new Date(now - DAY) },
                ],
            }));
            const skips = await readJoinHealthSkips({ find } as any, ['911111', '+912222', '913333'], now);
            expect(find).toHaveBeenCalledWith(
                { _id: { $in: ['911111', '+911111', '912222', '+912222', '913333', '+913333'] } },
                expect.objectContaining({ projection: { spamStatus: 1, limitedUntil: 1, verdictAt: 1, spamCheckedAt: 1 } }),
            );
            expect([...skips.entries()]).toEqual([['911111', 'limited']]);
        });

        it('throws when accountHealth cannot be read (callers fail closed)', async () => {
            await expect(readJoinHealthSkips(null, ['911111'], now)).rejects.toThrow('accountHealth');
        });
    });

    it('formatSupplyLine masks the mobile and prints a greppable prefix', () => {
        expect(formatSupplyLine('join', { pool: 'promote', mobile: '919876543210', lowTry: 3, queued: 17 }))
            .toBe('[channel-supply] kind=join pool=promote mobile=••••3210 lowTry=3 queued=17');
    });
});
