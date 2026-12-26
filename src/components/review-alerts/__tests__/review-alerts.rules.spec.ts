import {
    MAX_SINGLE_PER_WINDOW, alertPayload, blockWhy, creditWhy, pickBlockAlerts, pickCreditAlerts, rankAlerts, splitForSummary,
    summaryPayload, AlertCandidate,
} from '../review-alerts.rules';
import { MIN, NOW, RowSpec, row, snapshotOf } from './fixtures';
import { ChatUser } from '../../payment-proofs/payment-proofs.views';
import { PaymentProofRow } from '../../payment-proofs/schemas/payment-proof.schema';

const credit = (rows: PaymentProofRow[], users: ChatUser[] = [], now = NOW, marked = new Set<string>()) => {
    const s = snapshotOf(rows, users, now, marked);
    return pickCreditAlerts(s.items, s.users, now, s.marked);
};
const one = (spec: RowSpec, now = NOW) => credit([row(spec, now)], [], now).due;
const block = (rows: PaymentProofRow[], users: ChatUser[] = [], now = NOW) => {
    const s = snapshotOf(rows, users, now);
    return pickBlockAlerts(s.check, s.items, now);
};

describe('review alerts: Credit it? rules', () => {
    it('₹20 alerts, ₹19 does not', () => {
        expect(one({ ago: 15, amount: 20 })).toHaveLength(1);
        expect(one({ ago: 15, amount: 19 })).toHaveLength(0);
    });

    it('₹999 alerts, ₹1,000 does not (never credited by tg-aut)', () => {
        expect(one({ ago: 15, amount: 999 })).toHaveLength(1);
        expect(one({ ago: 15, amount: 1000 })).toHaveLength(0);
    });

    it('₹300 and over waits 3 min: not due at 2:59, due at 3:00, and nextDueAt says when', () => {
        const r = row({ ago: 0, amount: 300 });
        const early = credit([r], [], NOW + 3 * MIN - 1000);
        expect(early.due).toHaveLength(0);
        expect(early.nextDueAt).toBe(NOW + 3 * MIN);
        expect(credit([r], [], NOW + 3 * MIN).due).toHaveLength(1);
    });

    it('under ₹300 waits 10 min: ₹299 not due at 9:59, due at 10:00', () => {
        const r = row({ ago: 0, amount: 299 });
        const early = credit([r], [], NOW + 10 * MIN - 1000);
        expect(early.due).toHaveLength(0);
        expect(early.nextDueAt).toBe(NOW + 10 * MIN);
        expect(credit([r], [], NOW + 10 * MIN).due).toHaveLength(1);
    });

    it('no backlog: a screenshot 60 min old alerts, 61 min old does not', () => {
        expect(one({ ago: 60 })).toHaveLength(1);
        expect(one({ ago: 61 })).toHaveLength(0);
    });

    it('payee must be ours', () => {
        expect(one({ ago: 15, payee: 'foreign' })).toHaveLength(0);
        expect(one({ ago: 15, payee: 'unknown' })).toHaveLength(0);
    });

    it('payment must be finished (failed / not finished / unclear refused)', () => {
        for (const code of ['FAILED_PAYMENT', 'NOT_FINISHED', 'STATUS_UNCLEAR', 'NOT_PAID_TO_US']) {
            expect(one({ ago: 15, reasons: [code] })).toHaveLength(0);
        }
    });

    it('no fake sign: fake code, fake score at the line (40) or image model signs block it; score 39 does not', () => {
        expect(one({ ago: 15, reasons: ['EDITED_PICTURE'] })).toHaveLength(0);
        expect(one({ ago: 15, reasons: ['UTR_REUSED'] })).toHaveLength(0);
        expect(one({ ago: 15, fakeScore: 40 })).toHaveLength(0);
        expect(one({ ago: 15, fakeScore: 39 })).toHaveLength(1);
        expect(one({ ago: 15, fakeSignals: ['font mismatch'] })).toHaveLength(0);
    });

    it('outcomes that are not a missed credit never alert', () => {
        for (const outcome of ['not_ours', 'cross_client', 'over_limit', 'not_receipt', 'fraud_ask', 'fake_blocked', 'model_blocked', 'repeat', 'credited']) {
            expect(one({ ago: 15, outcome })).toHaveLength(0);
        }
    });

    it('details asked (old_time): ₹300 with NO_UTR_VELOCITY or DETAILS_PAGE_AWAITED alerts; ₹299 or no such code does not', () => {
        expect(one({ ago: 15, amount: 300, outcome: 'old_time', reasons: ['NO_UTR_VELOCITY'] })).toHaveLength(1);
        expect(one({ ago: 15, amount: 300, outcome: 'old_time', ask: { kind: 'old_time', state: 'open', reasons: ['DETAILS_PAGE_AWAITED'] } })).toHaveLength(1);
        expect(one({ ago: 15, amount: 299, outcome: 'old_time', reasons: ['NO_UTR_VELOCITY'] })).toHaveLength(0);
        expect(one({ ago: 15, amount: 300, outcome: 'old_time', reasons: ['OLD_TIME'] })).toHaveLength(0);
    });

    it('a reused receipt does not alert: same UTR credited in another chat, or same image as another chat', () => {
        const paid = row({ chatId: 'A1', ago: 50, outcome: 'credited', utr: 'TXN999888777' });
        expect(credit([paid, row({ chatId: 'B1', ago: 15, utr: 'TXN999888777' })]).due).toHaveLength(0);
        const img = row({ chatId: 'A2', ago: 50, outcome: 'not_ours', sha: 'same-img' });
        expect(credit([img, row({ chatId: 'B2', ago: 15, sha: 'same-img' })]).due).toHaveLength(0);
    });

    it('a repeat (same image again in the chat) does not alert a second screenshot', () => {
        const a = row({ ago: 30, sha: 'img-1' });
        const b = row({ ago: 15, sha: 'img-1' });
        const due = credit([a, b]).due;
        expect(due).toHaveLength(1);
        expect(due[0].proofId).toBe(`${a.clientId}-${a.chatId}-${a.telegramMsgId}`);
    });

    it('chat marked fake, muted (canReply 0) or a blocked web chat: no alert', () => {
        const r = row({ chatId: 'C1', ago: 15 });
        expect(credit([r], [{ chatId: 'C1', profile: 'ramya', fakePaymentAt: new Date(NOW - 5 * MIN) }]).due).toHaveLength(0);
        expect(credit([r], [{ chatId: 'C1', profile: 'ramya', canReply: 0 }]).due).toHaveLength(0);
        expect(credit([r], [], NOW, new Set(['C1'])).due).toHaveLength(0);
        expect(credit([r], [{ chatId: 'C1', profile: 'ramya', canReply: 1 }]).due).toHaveLength(1);
    });

    it('fixed itself: a credit in the chat after the screenshot drops it; a credit before does not', () => {
        const r = row({ chatId: 'D1', ago: 15 });
        expect(credit([r, row({ chatId: 'D1', ago: 10, outcome: 'credited' })]).due).toHaveLength(0);
        expect(credit([row({ chatId: 'D1', ago: 30, outcome: 'credited' }), r]).due).toHaveLength(1);
    });

    it('already reviewed (stamped): no alert', () => {
        expect(one({ ago: 15, review: { decision: 'fine', at: new Date(NOW - 2 * MIN) } })).toHaveLength(0);
    });

    it('one alert per chat and day: the highest amount', () => {
        const due = credit([row({ chatId: 'E1', ago: 40, amount: 100 }), row({ chatId: 'E1', ago: 20, amount: 250 }), row({ chatId: 'E1', ago: 15, amount: 150 })]).due;
        expect(due).toHaveLength(1);
        expect(due[0]).toEqual(expect.objectContaining({ key: 'E1:credit:2026-12-26', amount: 250, lane: 'credit', day: '2026-12-26' }));
    });

    it('reason words: No UTR, Details asked, else the code in words', () => {
        expect(creditWhy(['NO_UTR_VELOCITY'])).toBe('No UTR');
        expect(creditWhy(['DETAILS_PAGE_AWAITED', 'NO_REAL_REFERENCE'])).toBe('Details asked, No real reference');
        expect(creditWhy(['VISION_DOUBT'])).toBe('vision doubt');
        expect(creditWhy([])).toBe('Not credited');
    });
});

describe('review alerts: Block it? rules', () => {
    it('a credited chat in check group fake with no stamp alerts; amount = unreviewed credited ₹', () => {
        const alerts = block([row({ chatId: 'F1', ago: 5, outcome: 'credited', amount: 200, reasons: ['EDITED_PICTURE'] })]);
        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toEqual(expect.objectContaining({ key: 'F1:block:2026-12-26', lane: 'block', amount: 200, why: 'EDITED_PICTURE' }));
    });

    it('fake chance line: score 50 at ₹100 reaches the 50% line (alert), score 49 does not', () => {
        expect(block([row({ chatId: 'G1', ago: 5, outcome: 'credited', amount: 100, fakeScore: 50 })])).toHaveLength(1);
        expect(block([row({ chatId: 'G1', ago: 5, outcome: 'credited', amount: 100, fakeScore: 49 })])).toHaveLength(0);
    });

    it('stamped (reviewed) does not alert', () => {
        expect(block([row({ chatId: 'H1', ago: 5, outcome: 'credited', reasons: ['EDITED_PICTURE'], review: { decision: 'fine', at: new Date(NOW - MIN) } })])).toHaveLength(0);
    });

    it('muted or marked chats do not alert (they are in Fake & muted)', () => {
        const r = row({ chatId: 'I1', ago: 5, outcome: 'credited', reasons: ['EDITED_PICTURE'] });
        expect(block([r], [{ chatId: 'I1', profile: 'ramya', canReply: 0 }])).toHaveLength(0);
        expect(block([r], [{ chatId: 'I1', profile: 'ramya', fakePaymentAt: new Date(NOW - MIN), fakePaymentBy: 'op' }])).toHaveLength(0);
    });

    it('no backlog: newest unreviewed credit 60 min old alerts, 61 min old does not', () => {
        expect(block([row({ chatId: 'J1', ago: 60, outcome: 'credited', reasons: ['EDITED_PICTURE'] })])).toHaveLength(1);
        expect(block([row({ chatId: 'J1', ago: 61, outcome: 'credited', reasons: ['EDITED_PICTURE'] })])).toHaveLength(0);
    });

    it('sign words never carry what an image model read', () => {
        expect(blockWhy(['Image model: payer Priya Sharma'])).toBe('Image model doubt');
        expect(blockWhy(['Fake sign: EDITED_PICTURE, AI_WATERMARK, FAKE_TEXT'])).toBe('EDITED_PICTURE, AI_WATERMARK');
        expect(blockWhy([])).toBe('Fake sign');
    });
});

describe('review alerts: payload, rank, summary', () => {
    const cand = (o: Partial<AlertCandidate>): AlertCandidate => ({
        key: 'k', lane: 'credit', chatId: '987654321', day: '2026-12-26', clientId: 'ramya1', proofId: 'p', amount: 350,
        reasons: ['NO_UTR_VELOCITY'], why: 'No UTR', at: NOW, ...o,
    });

    it('credit payload: contract fields, tap url, no chat id or name in title/body', () => {
        const p = alertPayload(cand({}));
        expect(p).toEqual({
            type: 'review-alert', lane: 'credit', title: 'Credit it? ₹350', body: '₹350 not credited · ramya1 · No UTR',
            url: '/review?tab=all&result=not_credited&chat=987654321', tag: 'review:credit:987654321',
        });
        expect(`${p.title} ${p.body}`).not.toContain('987654321');
    });

    it('block payload: /review/check/<chatId>', () => {
        const p = alertPayload(cand({ lane: 'block', why: 'EDITED_PICTURE', amount: 200 }));
        expect(p).toEqual(expect.objectContaining({ lane: 'block', title: 'Block it? ₹200', body: '₹200 credited · ramya1 · EDITED_PICTURE', url: '/review/check/987654321' }));
        expect(`${p.title} ${p.body}`).not.toContain('987654321');
    });

    it('rank: amount, then newest', () => {
        const r = rankAlerts([cand({ key: 'a', amount: 100, at: NOW }), cand({ key: 'b', amount: 300, at: NOW - MIN }), cand({ key: 'c', amount: 100, at: NOW - 5 * MIN })]);
        expect(r.map((x) => x.key)).toEqual(['b', 'a', 'c']);
    });

    it(`more than ${MAX_SINGLE_PER_WINDOW} in 10 min become one summary; a rest of one goes single`, () => {
        const xs = ['a', 'b', 'c', 'd', 'e'].map((key) => cand({ key }));
        expect(splitForSummary(xs.slice(0, 3), 0)).toEqual({ singles: xs.slice(0, 3), summary: [] });
        const s = splitForSummary(xs, 0);
        expect(s.singles.map((x) => x.key)).toEqual(['a', 'b', 'c']);
        expect(s.summary.map((x) => x.key)).toEqual(['d', 'e']);
        expect(splitForSummary(xs.slice(0, 4), 0).summary).toEqual([]);
        expect(splitForSummary(xs, 3)).toEqual({ singles: [], summary: xs });
        const p = summaryPayload(xs);
        expect(p).toEqual(expect.objectContaining({ type: 'review-alert', title: '5 to review', tag: 'review:summary' }));
        expect(p.body).not.toContain('987654321');
    });
});
