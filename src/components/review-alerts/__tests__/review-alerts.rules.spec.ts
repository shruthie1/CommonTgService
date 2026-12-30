import {
    MAX_SINGLE_PER_WINDOW, alertPayload, blockWhy, creditWhy, owedCallCredits, pickBlockAlerts, pickCreditAlerts, pickNoCallAlerts, pickPaidAlerts,
    pickRefusedAlerts, rankAlerts,
    splitForSummary, summaryPayload, AlertCandidate,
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

describe('pickPaidAlerts (owner 2026-12-30): every credited payment of ₹200 or more', () => {
    const paid = (...specs: RowSpec[]) => pickPaidAlerts(snapshotOf(specs.map((o) => row(o))).items, NOW);

    it('₹200 is told, ₹199 is not', () => {
        expect(paid({ ago: 1, outcome: 'credited', amount: 200 }, { ago: 1, outcome: 'credited', amount: 199 }).map((a) => a.amount)).toEqual([200]);
    });

    it('two payments of one chat on one day are two alerts, each with its own tag', () => {
        const two = paid({ ago: 9, outcome: 'credited', amount: 300 }, { ago: 1, outcome: 'credited', amount: 250 });
        expect(two.map((a) => a.amount)).toEqual([300, 250]);
        expect(new Set(two.map((a) => a.key)).size).toBe(2);
        expect(new Set(two.map((a) => alertPayload(a).tag)).size).toBe(2);
    });

    it.each(['other', 'old_time', 'fraud_ask', 'not_ours', 'repeat', 'over_limit'])('not credited (%s): no paid alert', (outcome) => {
        expect(paid({ ago: 1, outcome, amount: 350 })).toEqual([]);
    });

    it('older than an hour: no backlog', () => {
        expect(paid({ ago: 61, outcome: 'credited', amount: 350 })).toEqual([]);
    });

    it('the push says the amount and client, opens the credited list of that chat, and carries no chat id in its text', () => {
        const p = alertPayload(paid({ ago: 1, outcome: 'credited', amount: 350, chatId: '5550009' })[0]);
        expect(p).toMatchObject({ lane: 'paid', title: 'Paid ₹350', body: '₹350 credited · ramya1', url: '/review?tab=all&result=credited&chat=5550009' });
        expect(`${p.title} ${p.body}`).not.toContain('5550009');
    });
});

describe('pickRefusedAlerts: Check this payment (a refused screenshot that may be genuine)', () => {
    /** The payment check asked for proof on a soft sign and blocked the chat 5 min later (canReply 0, system mark). */
    const blockedAsk = (ago: number, reasons = ['TXN_ID_DATE_MISMATCH']): RowSpec['ask'] => ({
        kind: 'fraud', state: 'open', reasons, openedAt: new Date(NOW - ago * MIN), blockedAt: new Date(NOW - (ago - 5) * MIN),
    });
    const blocked = (o: Partial<RowSpec> & { ago: number }): RowSpec => ({
        outcome: 'fraud_ask', reasons: ['TXN_ID_DATE_MISMATCH'], amount: 150, ask: blockedAsk(o.ago, o.reasons ?? ['TXN_ID_DATE_MISMATCH']), ...o,
    });
    const unreadable = (o: Partial<RowSpec> & { ago: number }): RowSpec => ({ outcome: 'other', reasons: ['PAYEE_UNKNOWN'], payee: 'unknown', amount: 150, ...o });
    const botMark = (chatId = '5550001'): ChatUser => ({ chatId, profile: 'ramya', canReply: 0, fakePaymentAt: new Date(NOW - 10 * MIN), fakePaymentBy: 'system:proof-gate' });
    const refused = (rows: PaymentProofRow[], users: ChatUser[] = [botMark()], now = NOW) => {
        const s = snapshotOf(rows, users, now);
        return pickRefusedAlerts(s.items, s.users, now);
    };
    const due = (specs: RowSpec[], users?: ChatUser[], now = NOW) => refused(specs.map((o) => row(o, now)), users, now).due;

    it('blocked by the bot on a soft sign: alerts, even though the chat is blocked (canReply 0, system mark)', () => {
        const d = due([blocked({ ago: 20 })]);
        expect(d).toEqual([expect.objectContaining({ key: '5550001:refused:2026-12-26', lane: 'refused', amount: 150, reasons: ['blocked'], why: 'Blocked by bot' })]);
    });

    it('payee unreadable (outcome other + PAYEE_UNKNOWN): alerts', () => {
        expect(due([unreadable({ ago: 20 })], [])).toEqual([expect.objectContaining({ lane: 'refused', reasons: ['payee_unknown'], why: 'Payee unreadable' })]);
    });

    it('neither reason: no alert (asked for proof but not blocked; other without PAYEE_UNKNOWN; PAYEE_UNKNOWN on another outcome)', () => {
        expect(due([{ ago: 20, outcome: 'fraud_ask', reasons: ['TXN_ID_DATE_MISMATCH'], ask: { kind: 'fraud', state: 'open', openedAt: new Date(NOW - 20 * MIN) } }], [])).toEqual([]);
        expect(due([{ ago: 20, outcome: 'other', reasons: ['AMOUNT_BELOW_MIN'], payee: 'unknown' }], [])).toEqual([]);
        expect(due([{ ago: 20, outcome: 'old_time', reasons: ['PAYEE_UNKNOWN'] }], [])).toEqual([]);
        expect(due([{ ago: 20, outcome: 'credited', reasons: ['PAYEE_UNKNOWN'] }], [])).toEqual([]);
    });

    it.each(['blocked', 'payee_unknown'])('%s: ₹20 to under ₹1,000 only', (why) => {
        const make = why === 'blocked' ? blocked : unreadable;
        expect(due([make({ ago: 20, amount: 20 })]).map((a) => a.amount)).toEqual([20]);
        expect(due([make({ ago: 20, amount: 19 })])).toEqual([]);
        expect(due([make({ ago: 20, amount: 999 })]).map((a) => a.amount)).toEqual([999]);
        expect(due([make({ ago: 20, amount: 1000 })])).toEqual([]);
    });

    const PROVEN = ['DISCLAIMER_SHORT', 'DISCLAIMER_LONG', 'SECOND_FAKE', 'LAXMI_PAYEE', 'PERSONA_PAYEE', 'UPI_NOT_OURS', 'FAKE_TEXT',
        'EDITED_PICTURE', 'AI_WATERMARK', 'BLOCKLIST_A', 'UTR_REUSED_OTHER_AMOUNT'];
    it.each(PROVEN)('hard proof %s: never alerts, blocked or unreadable', (code) => {
        expect(due([blocked({ ago: 20, reasons: [code] })])).toEqual([]);
        expect(due([unreadable({ ago: 20, reasons: ['PAYEE_UNKNOWN', code] })], [])).toEqual([]);
    });

    it('hard proof only in the ask (SECOND_FAKE on the block): no alert', () => {
        expect(due([{ ...blocked({ ago: 20 }), ask: blockedAsk(20, ['SECOND_FAKE']) }])).toEqual([]);
    });

    it.each(['FAILED_PAYMENT', 'FAILED_PAYMENT_TO_SCREEN', 'NOT_FINISHED', 'STATUS_FAILED', 'STATUS_PENDING'])('failed or unfinished payment (%s): no alert', (code) => {
        expect(due([blocked({ ago: 20, reasons: ['TXN_ID_DATE_MISMATCH', code] })])).toEqual([]);
        expect(due([unreadable({ ago: 20, reasons: ['PAYEE_UNKNOWN', code] })], [])).toEqual([]);
    });

    it.each(['cross_client', 'not_ours', 'repeat', 'not_receipt', 'over_limit'])('outcome %s: no alert, even when the bot blocked', (outcome) => {
        expect(due([blocked({ ago: 20, outcome })])).toEqual([]);
    });

    it('a repeat in the chat (same image again) alerts once, for the first screenshot', () => {
        const a = row(unreadable({ ago: 30, sha: 'img-r' }));
        const b = row(unreadable({ ago: 20, sha: 'img-r' }));
        const d = refused([a, b], []).due;
        expect(d.map((x) => x.proofId)).toEqual([`${a.clientId}-${a.chatId}-${a.telegramMsgId}`]);
    });

    it('a reused receipt: same UTR credited in another chat, or same image as another chat: no alert', () => {
        expect(refused([row({ chatId: 'A1', ago: 50, outcome: 'credited', utr: 'TXN111222333' }), row(unreadable({ chatId: 'B1', ago: 20, utr: 'TXN111222333' }))], []).due).toEqual([]);
        expect(refused([row({ chatId: 'A2', ago: 50, outcome: 'not_ours', sha: 'img-x' }), row(unreadable({ chatId: 'B2', ago: 20, sha: 'img-x' }))], []).due).toEqual([]);
    });

    it('credited since in the chat: no alert; a credit before it does not count', () => {
        expect(due([blocked({ ago: 30 }), { ago: 15, outcome: 'credited' }])).toEqual([]);
        expect(due([{ ago: 40, outcome: 'credited' }, blocked({ ago: 30 })])).toHaveLength(1);
    });

    it('reviewed (stamped after the block): no alert', () => {
        expect(due([blocked({ ago: 30, review: { decision: 'fine', at: new Date(NOW - 2 * MIN) } })])).toEqual([]);
        expect(due([unreadable({ ago: 30, review: { decision: 'fake', at: new Date(NOW - 2 * MIN) } })], [])).toEqual([]);
    });

    it('marked fake by an operator: no alert; the payment check\'s own mark does not count', () => {
        const op: ChatUser = { chatId: '5550001', profile: 'ramya', canReply: 0, fakePaymentAt: new Date(NOW - 2 * MIN), fakePaymentBy: 'tg-chats' };
        const noBy: ChatUser = { chatId: '5550001', profile: 'ramya', canReply: 0, fakePaymentAt: new Date(NOW - 2 * MIN) };
        expect(due([blocked({ ago: 20 })], [op])).toEqual([]);
        expect(due([blocked({ ago: 20 })], [noBy])).toEqual([]);
        expect(due([blocked({ ago: 20 })], [botMark(), { chatId: '5550001', profile: 'kavya', canReply: 1 }])).toHaveLength(1);
    });

    it('waits like Credit it: under ₹300 10 min, ₹300+ 3 min, and nextDueAt says when', () => {
        const r = row(unreadable({ ago: 0, amount: 100 }));
        const early = refused([r], [], NOW + 10 * MIN - 1000);
        expect(early).toEqual({ due: [], nextDueAt: NOW + 10 * MIN });
        expect(refused([r], [], NOW + 10 * MIN).due).toHaveLength(1);
        expect(refused([row(unreadable({ ago: 0, amount: 300 }))], [], NOW + 3 * MIN).due).toHaveLength(1);
    });

    it('no backlog: 60 min old alerts, 61 min old does not', () => {
        expect(due([unreadable({ ago: 60 })], [])).toHaveLength(1);
        expect(due([unreadable({ ago: 61 })], [])).toEqual([]);
    });

    it('one alert per chat and IST day: the highest amount; another chat is its own alert', () => {
        const d = due([unreadable({ ago: 50, amount: 100 }), blocked({ ago: 40, amount: 250 }), unreadable({ ago: 30, amount: 50 }), unreadable({ chatId: '5550002', ago: 30, amount: 40 })]);
        expect(d.map((a) => [a.key, a.amount]).sort()).toEqual([['5550001:refused:2026-12-26', 250], ['5550002:refused:2026-12-26', 40]]);
    });

    it('the push: amount, client and reason; opens the not-credited list of that chat; no chat id or name in its text', () => {
        const p = alertPayload(due([blocked({ ago: 20, chatId: '5550009', amount: 50 })], [botMark('5550009')])[0]);
        expect(p).toEqual({
            type: 'review-alert', lane: 'refused', title: 'Check this payment ₹50', body: '₹50 refused · ramya1 · Blocked by bot',
            url: '/review?tab=all&result=not_credited&chat=5550009', tag: 'review:refused:5550009',
        });
        expect(`${p.title} ${p.body}`).not.toContain('5550009');
    });

    it('a summary of refused alerts only opens the not-credited list', () => {
        const xs = due(['5551', '5552'].map((chatId) => unreadable({ chatId, ago: 20 })), []);
        expect(summaryPayload(xs)).toEqual(expect.objectContaining({ lane: 'refused', url: '/review?tab=all&result=not_credited' }));
    });
});

describe('review alerts: No call yet (hand credit with no connected call)', () => {
    type Stamps = Parameters<typeof pickNoCallAlerts>[1];
    const noCall = (rows: PaymentProofRow[], opts: { users?: ChatUser[]; calls?: Stamps; now?: number; marked?: Set<string> } = {}) => {
        const now = opts.now ?? NOW;
        const s = snapshotOf(rows, opts.users ?? [], now, opts.marked ?? new Set());
        return pickNoCallAlerts(owedCallCredits(s.items, s.users, now, s.marked), opts.calls ?? new Map(), now);
    };
    const handCredited = (o: Partial<RowSpec> = {}) => row({ chatId: '6660001', ago: 30, amount: 100, handCreditAgo: 15, ...o });

    it('alerts 15 min after the credit, not at 14 (nextDueAt = the 15th minute)', () => {
        const due = noCall([handCredited({ handCreditAgo: 15 })]);
        expect(due.due).toEqual([expect.objectContaining({
            key: expect.stringMatching(/:nocall$/), lane: 'nocall', chatId: '6660001', amount: 100, at: NOW - 15 * MIN,
        })]);
        const early = noCall([handCredited({ handCreditAgo: 14 })]);
        expect(early.due).toEqual([]);
        expect(early.nextDueAt).toBe(NOW + MIN);
    });

    it('waits from the credit time, not the screenshot: a screenshot 5 h old credited 15 min ago alerts', () => {
        expect(noCall([handCredited({ ago: 300, handCreditAgo: 15 })]).due).toHaveLength(1);
        // Credited more than an hour ago: no backlog.
        expect(noCall([handCredited({ ago: 300, handCreditAgo: 61 })]).due).toHaveLength(0);
    });

    it('₹30 owes a call, ₹29 does not (ladder PAID_MIN)', () => {
        expect(noCall([handCredited({ amount: 30 })]).due).toHaveLength(1);
        expect(noCall([handCredited({ amount: 29 })]).due).toHaveLength(0);
    });

    it('a call that connected after the credit (in-house callProgress) stops it; one before the credit does not', () => {
        const r = handCredited();
        const key = `${r.chatId}:${r.profile}`;
        const after: Stamps = new Map([[key, { callProgress: { v1: { updatedAt: NOW - 10 * MIN } } }]]);
        const before: Stamps = new Map([[key, { callProgress: { v1: { updatedAt: NOW - 16 * MIN } } }]]);
        expect(noCall([r], { calls: after }).due).toHaveLength(0);
        expect(noCall([r], { calls: before }).due).toHaveLength(1);
    });

    it('a show completed after the credit (callTime, stamped 5 min back) stops it; an older callTime does not', () => {
        const r = handCredited();
        const key = `${r.chatId}:${r.profile}`;
        // Completed 12 min ago, 3 min after the credit: callTime = completion - 5 min = 17 min ago.
        expect(noCall([r], { calls: new Map([[key, { callTime: NOW - 17 * MIN }]]) }).due).toHaveLength(0);
        expect(noCall([r], { calls: new Map([[key, { callTime: NOW - 40 * MIN }]]) }).due).toHaveLength(1);
    });

    it('a connected call waiting to become due sets no wake-up', () => {
        const r = handCredited({ handCreditAgo: 5 });
        const calls: Stamps = new Map([[`${r.chatId}:${r.profile}`, { callProgress: { v1: { updatedAt: NOW - MIN } } }]]);
        expect(noCall([r], { calls })).toEqual({ due: [], nextDueAt: null });
    });

    it('a call on another persona row of the chat does not count: the credited persona owes it', () => {
        const r = handCredited({ profile: 'ramya' });
        const calls: Stamps = new Map([[`${r.chatId}:kavya`, { callProgress: { v1: { updatedAt: NOW - MIN } } }]]);
        expect(noCall([r], { calls }).due).toHaveLength(1);
    });

    it('web chats have no Telegram call: never', () => {
        expect(noCall([handCredited({ chatId: 'web_abc123' })]).due).toHaveLength(0);
    });

    it('uncredited, stamped fake, chat marked fake or muted: never', () => {
        expect(noCall([handCredited({ uncredited: { state: 'done' } })]).due).toHaveLength(0);
        expect(noCall([handCredited({ uncredited: { state: 'pending' } })]).due).toHaveLength(0);
        expect(noCall([handCredited({ review: { decision: 'fake', at: new Date(NOW - MIN) } as any })]).due).toHaveLength(0);
        expect(noCall([handCredited()], { marked: new Set(['6660001']) }).due).toHaveLength(0);
        expect(noCall([handCredited()], { users: [{ chatId: '6660001', profile: 'ramya', fakePaymentAt: new Date(NOW - MIN) }] }).due).toHaveLength(0);
        expect(noCall([handCredited()], { users: [{ chatId: '6660001', profile: 'kavya', canReply: 0 }] }).due).toHaveLength(0);
        // Control: a normal row on the chat does not stop it.
        expect(noCall([handCredited()], { users: [{ chatId: '6660001', profile: 'ramya', canReply: 1 }] }).due).toHaveLength(1);
    });

    it('only hand credits: a bot credit, a pending or failed hand credit and an uncredited hold never', () => {
        expect(noCall([row({ chatId: '6660001', ago: 20, amount: 100, outcome: 'credited' })]).due).toHaveLength(0);
        expect(noCall([row({ chatId: '6660001', ago: 20, amount: 100 })]).due).toHaveLength(0);
        for (const state of ['pending', 'failed'] as const) {
            const r = handCredited();
            r.handCredit = { ...r.handCredit, state };
            expect(noCall([r]).due).toHaveLength(0);
        }
    });

    it('push text has no chat id or name; the tap opens the chat on the review page', () => {
        const [c] = noCall([handCredited({ chatId: '6660001', clientId: 'ramya1' })]).due;
        const p = alertPayload(c);
        expect(p).toEqual({
            type: 'review-alert', lane: 'nocall', title: 'No call yet ₹100', body: '₹100 credited by hand · ramya1 · no call in 15 min',
            url: '/review?tab=all&result=credited&chat=6660001', tag: `review:nocall:${c.proofId}`,
        });
        expect(`${p.title} ${p.body}`).not.toContain('6660001');
    });
});
