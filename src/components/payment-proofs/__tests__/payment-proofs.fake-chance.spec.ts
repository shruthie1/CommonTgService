/**
 * fakeChance: an own transaction ID on every credit halves only the doubtful sibling sign (owner 2026-12-26).
 * An edited or made-up sibling keeps its full chance: a unique ID is not proof that the money came.
 */
import { AnswerCounts, OWN_ID_FACTOR, START_CHANCE, fakeChance, fakeCutoff } from '../payment-proofs.fake-chance';

const none: AnswerCounts = new Map();

describe('fakeChance with own transaction IDs', () => {
    it('a hard sibling keeps its full chance and reaches the ₹200 line', () => {
        const c = fakeChance([{ key: 'sibling_hard', label: 'EDITED_PICTURE' }], none, true);
        expect(c).toBe(START_CHANCE.sibling_hard);
        expect(c).toBeGreaterThanOrEqual(fakeCutoff(200));
    });

    it('a soft sibling is halved and stays under the line even at ₹500', () => {
        const c = fakeChance([{ key: 'sibling_soft', label: 'DATE_IN_FUTURE' }], none, true);
        expect(c).toBe(Math.round(START_CHANCE.sibling_soft * OWN_ID_FACTOR * 100) / 100);
        expect(c).toBeLessThan(fakeCutoff(500));
    });

    it('no signs is zero', () => expect(fakeChance([], none, true)).toBe(0));
});
