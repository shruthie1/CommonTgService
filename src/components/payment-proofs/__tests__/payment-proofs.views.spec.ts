/**
 * Payments review views (tg-chats redesign phase 1, owner approved 2026-11-07): "Check these" (one entry per chat),
 * "Fake & muted" (one entry per muted / marked chat) and "Refused but looks genuine" (one entry per proof).
 * Pure rules over rows already run through classify + buildReviewModel; fixtures are small realistic chats.
 */
import { DEFAULT_REVIEW_OPTIONS, buildReviewModel, classify, stampOf } from '../payment-proofs.classify';
import { ASK_UNANSWERED_MS, ChatUser, RefusedEntry, RefusedKind, buildViews, isHiddenEntry, isRealFakeReason } from '../payment-proofs.views';

const T0 = Date.parse('2026-11-06T06:00:00Z'); // 11:30 IST
let n = 0;
const oid = () => (++n).toString(16).padStart(24, '0');
const row = (over: Record<string, unknown> = {}): any => {
    const id = oid();
    const t = T0 + n * 60_000;
    return {
        _id: id, chatId: '5550001', profile: 'ramya', clientId: 'ramya1', telegramMsgId: n, createdAt: new Date(t),
        time: { state: 'known', epochMs: t - 2 * 60_000 }, imageSha256: `sha-${id}`, utr: `UTR${id.slice(-8)}`,
        proofId: `ramya1-${(over.chatId as string) ?? '5550001'}-${n}`, ...over,
    };
};
const credited = (amount: number, over: Record<string, unknown> = {}) =>
    row({ servedAt: new Date(), creditAmount: amount, amount, verdict: { outcome: 'credited', reasons: [], payee: 'ours', fakeScore: 0, fakeSignals: [] }, ...over });
const refused = (outcome: string, reasons: string[], over: Record<string, unknown> = {}) =>
    row({ amount: 100, verdict: { outcome, reasons, payee: 'ours', fakeScore: 0, fakeSignals: [] }, ...over });
const user = (chatId: string, profile: string, over: Partial<ChatUser> = {}): ChatUser =>
    ({ chatId, profile, clientId: `${profile}1`, username: `u${chatId.slice(-4)}`, canReply: 1, payAmount: 0, ...over });

/** The refused entries of one kind: genuine (refused but looks genuine) or fake (the bot called it fake). */
const ofKind = (v: { refused: RefusedEntry[] }, kind: RefusedKind) => v.refused.filter((e) => e.kind === kind);

function views(rows: any[], users: ChatUser[] = []) {
    const items = rows.map((r) => ({ row: r, c: classify(r) }));
    const byChat = new Map<string, ChatUser[]>();
    for (const u of users) byChat.set(u.chatId, [...(byChat.get(u.chatId) ?? []), u]);
    const marked = (chat: string) => (byChat.get(chat) ?? []).some((u) => !!u.fakePaymentAt);
    buildReviewModel(items, marked, DEFAULT_REVIEW_OPTIONS);
    return buildViews(items, byChat, DEFAULT_REVIEW_OPTIONS);
}

beforeEach(() => { n = 0; });

describe('isRealFakeReason: only real tamper codes', () => {
    it.each(['PERSONA_PAYEE', 'UPI_NOT_OURS', 'LAXMI_PAYEE', 'FAKE_TEXT', 'EDITED_PICTURE', 'AI_WATERMARK', 'LLM_FAKE_FUTURE_DATE',
        'FUTURE_TIME', 'FUTURE_DATE', 'DATE_IN_FUTURE', 'DISCLAIMER_SHORT', 'DISCLAIMER_LONG', 'BLOCKLIST_A', 'UTR_REUSED',
        'UTR_REUSED_OTHER_AMOUNT'])('%s is real', (code) => expect(isRealFakeReason(code)).toBe(true));
    it.each(['CREDITED_ELSEWHERE', 'SAME_FILE', 'SAME_UTR', 'FAILED_PAYMENT_TO_SCREEN', 'NO_REAL_REFERENCE', 'IMPOSSIBLE_REFERENCE',
        'SECOND_FAKE', 'FAKE_WARNING_OPEN', 'OLD_PAYMENT', 'REPEAT_FILE', 'NOT_PAID_TO_US'])('%s is not', (code) => expect(isRealFakeReason(code)).toBe(false));
});

describe('view check ("Check these"): one entry per chat', () => {
    it('groups persona rows of one chat into one entry with the whole credit history, oldest first, repeats hidden', () => {
        const sha = 'same-shot';
        const v = views([
            credited(300, { profile: 'ramya' }),
            credited(300, { profile: 'kavya', clientId: 'kavya1' }),
            row({ profile: 'kavya', clientId: 'kavya1', imageSha256: sha, amount: 300, verdict: { outcome: 'repeat', reasons: ['REPEAT_FILE'] } }),
            row({ profile: 'kavya', clientId: 'kavya1', imageSha256: sha, amount: 300, verdict: { outcome: 'repeat', reasons: ['REPEAT_FILE'] } }),
        ], [user('5550001', 'ramya'), user('5550001', 'kavya')]);
        expect(v.check).toHaveLength(1);
        const e = v.check[0];
        expect(e).toMatchObject({ chatId: '5550001', username: 'u0001', clients: ['kavya1', 'ramya1'], personas: ['kavya', 'ramya'], totalCredited: 600 });
        expect(e.history.map((h) => [h.amount, h.profile, h.outcome])).toEqual([[300, 'ramya', 'credited'], [300, 'kavya', 'credited']]);
        expect(e.highValue).toBe(true);
        expect(e.fakeSignal).toBe(false);
        expect(e.reasons.every((r) => r.kind === 'high')).toBe(true);
        expect(e.pendingProofIds).toHaveLength(2);
    });

    it('own real fake code, fake score >= 40 and image-model signals are fake signals (any amount)', () => {
        const v = views([
            credited(50, { chatId: '1', verdict: { outcome: 'credited', reasons: ['FAKE_TEXT'], payee: 'ours', fakeScore: 0, fakeSignals: [] } }),
            credited(50, { chatId: '2', verdict: { outcome: 'credited', reasons: [], payee: 'ours', fakeScore: 45, fakeSignals: [] } }),
            credited(50, { chatId: '3', verdict: { outcome: 'credited', reasons: [], payee: 'ours', fakeScore: 0, fakeSignals: ['font mismatch'] } }),
        ]);
        expect(v.check.map((e) => [e.chatId, e.fakeSignal]).sort()).toEqual([['1', true], ['2', true], ['3', true]]);
        const labels = v.check.flatMap((e) => e.reasons.map((r) => `${r.kind}:${r.label}`));
        expect(labels).toEqual(expect.arrayContaining(['fake:Fake sign: FAKE_TEXT', 'fake:Fake score 45', 'fake:Image model: font mismatch']));
    });

    it('a sibling with a real tamper code is a fake signal; weak siblings (own resend, failed payment, no real reference, impossible reference) are not', () => {
        const v = views([
            credited(80, { chatId: 'A' }),
            refused('fraud_ask', ['PERSONA_PAYEE'], { chatId: 'A' }),
            credited(80, { chatId: 'B' }),
            refused('cross_client', ['CREDITED_ELSEWHERE', 'SAME_FILE'], { chatId: 'B' }),
            refused('fake_blocked', ['FAILED_PAYMENT_TO_SCREEN', 'SECOND_FAKE'], { chatId: 'B' }),
            refused('fraud_ask', ['NO_REAL_REFERENCE', 'FAKE_WARNING_OPEN'], { chatId: 'B' }),
            refused('old_time', ['IMPOSSIBLE_REFERENCE'], { chatId: 'B' }),
        ]);
        expect(v.check.map((e) => e.chatId)).toEqual(['A']);
        expect(v.check[0].reasons).toEqual([expect.objectContaining({ kind: 'fake', label: 'Chat sent a fake receipt: PERSONA_PAYEE' })]);
    });

    it('cross_client SAME_FILE counts only when the file came from ANOTHER chat', () => {
        const sha = 'shared-file';
        const v = views([
            credited(80, { chatId: 'other', imageSha256: sha }),
            credited(80, { chatId: 'C' }),
            refused('cross_client', ['CREDITED_ELSEWHERE', 'SAME_FILE'], { chatId: 'C', imageSha256: sha }),
        ]);
        expect(v.check.map((e) => e.chatId)).toEqual(['C']);
        expect(v.check[0].reasons[0].label).toBe('Chat sent a fake receipt: same file as another chat');
    });

    it('a credited copy of another chat\'s UTR or image is a fake signal; the first chat to send it is not', () => {
        const v = views([
            credited(90, { chatId: 'orig', utr: 'UTR123456', imageSha256: 'img-1' }),
            credited(90, { chatId: 'copy', utr: 'UTR123456' }),
            credited(90, { chatId: 'img', imageSha256: 'img-1', utr: 'UTR999999' }),
        ]);
        expect(v.check.map((e) => e.chatId).sort()).toEqual(['copy', 'img']);
        const labels = v.check.flatMap((e) => e.reasons.map((r) => r.label));
        expect(labels).toEqual(expect.arrayContaining(['Reused UTR of another chat', 'Same image as another chat']));
    });

    it('the genuine original is not tainted by its own edited copy (owner 2026-11-04)', () => {
        const v = views([
            credited(100, { chatId: 'D', utr: 'UTR777777' }),
            refused('fraud_ask', ['UTR_REUSED_OTHER_AMOUNT'], { chatId: 'D', utr: 'UTR777777', amount: 1000 }),
        ]);
        expect(v.check).toEqual([]);
    });

    it('high value: non-repeat credit over ₹200 enters; ₹200 does not; a repeat over ₹200 does not', () => {
        const v = views([credited(201, { chatId: 'hi' }), credited(200, { chatId: 'lo' })]);
        expect(v.check.map((e) => e.chatId)).toEqual(['hi']);
        expect(v.check[0].reasons).toEqual([expect.objectContaining({ kind: 'high', label: 'High value: ₹201 (over ₹200)' })]);
    });

    it('a payer name shared with a marked chat alone is NOT a reason (precision 0/15)', () => {
        const v = views([
            credited(90, { chatId: 'M', ocr: { payerName: 'Ravi Kumar' } }),
            credited(90, { chatId: 'P', ocr: { payerName: 'Ravi Kumar' } }),
        ], [user('M', 'ramya', { fakePaymentAt: new Date(T0), canReply: 0 }), user('P', 'ramya')]);
        expect(v.check).toEqual([]);
    });

    it('leaves marked and muted chats to the muted view; a fully stamped chat carries its stamp; a partly stamped one none', () => {
        const v = views([
            credited(300, { chatId: 'mk' }),
            credited(300, { chatId: 'rv', review: { decision: 'fine', at: new Date(T0) } }),
            credited(300, { chatId: 'pt' }),
            credited(250, { chatId: 'pt', review: { decision: 'fine', at: new Date(T0) } }),
            credited(300, { chatId: 'mu' }),
        ], [user('mk', 'ramya', { fakePaymentAt: new Date(T0), canReply: 0 }), user('mu', 'ramya', { canReply: 0 })]);
        expect(v.check.map((e) => [e.chatId, e.stamp])).toEqual([['pt', null], ['rv', { decision: 'fine', at: new Date(T0).toISOString() }]]);
        expect(v.check[0]).toMatchObject({ reviewed: true, reviewedCount: 1, totalCredited: 550 });
        expect(v.check[0].pendingProofIds).toHaveLength(1);
        expect(v.muted.map((e) => e.chatId).sort()).toEqual(['mk', 'mu']);
    });

    it('sorts fake-signal chats first, then by unreviewed credited ₹', () => {
        const v = views([
            credited(500, { chatId: 'big' }),
            credited(250, { chatId: 'mid' }),
            credited(20, { chatId: 'fake', verdict: { outcome: 'credited', reasons: ['EDITED_PICTURE'], payee: 'ours', fakeScore: 0, fakeSignals: [] } }),
        ]);
        expect(v.check.map((e) => e.chatId)).toEqual(['fake', 'big', 'mid']);
    });
});

describe('view muted ("Fake & muted"): one entry per chat with fakePaymentAt or canReply 0', () => {
    it('operator mark: source, when, by, reason, stored proof ids as evidence, pre-mark canReply, credited ₹', () => {
        const p = credited(300, { chatId: 'OM' });
        const v = views([p], [
            user('OM', 'ramya', {
                canReply: 0, fakePaymentAt: new Date('2026-11-06T16:10:00Z'), fakePaymentBy: 'tg-chats', fakePaymentReason: 'edited',
                fakePaymentPrev: { payAmount: 300, canReply: 1 }, fakePaymentProofIds: [p.proofId],
            }),
        ]);
        expect(v.muted).toHaveLength(1);
        expect(v.muted[0]).toMatchObject({
            chatId: 'OM', source: 'operator_mark', by: 'tg-chats', reason: 'edited', at: '2026-11-06T16:10:00.000Z',
            preMarkCanReply: 1, creditedAmount: 300, ownFakeSign: false, likelyWrong: true,
        });
        expect(v.muted[0].evidence.map((e) => e.proofId)).toEqual([p.proofId]);
    });

    it('a marked chat with no proofs in the window is still listed', () => {
        const v = views([], [user('OLD', 'ramya', { canReply: 0, fakePaymentAt: new Date(T0), fakePaymentReason: 'r' })]);
        expect(v.muted.map((e) => [e.chatId, e.source, e.creditedAmount])).toEqual([['OLD', 'operator_mark', 0]]);
    });

    it('payment-check fraud block: blockedAt and ask reason codes; evidence = the blocked proofs', () => {
        const blocked = refused('fake_blocked', ['PERSONA_PAYEE'], {
            chatId: 'FB', ask: { kind: 'fraud', state: 'open', reasons: ['PERSONA_PAYEE'], openedAt: new Date(T0), blockedAt: new Date('2026-11-06T07:00:00Z') },
        });
        const v = views([blocked], [user('FB', 'ramya', { canReply: 0 })]);
        expect(v.muted[0]).toMatchObject({ source: 'fraud_block', at: '2026-11-06T07:00:00.000Z', reasonCodes: ['PERSONA_PAYEE'], ownFakeSign: true, likelyWrong: false });
        expect(v.muted[0].evidence.map((e) => e.proofId)).toEqual([blocked.proofId]);
    });

    it('a resolved / closed fraud ask is not the source; nothing recorded = unknown (scam strikes are not inferable)', () => {
        const v = views([
            credited(150, { chatId: 'UN' }),
            refused('fake_blocked', ['FAKE_TEXT'], { chatId: 'UN', ask: { kind: 'fraud', state: 'resolved', blockedAt: new Date(T0) } }),
        ], [user('UN', 'ramya', { canReply: 0, cheatCount: 0 })]);
        expect(v.muted[0]).toMatchObject({ source: 'unknown', at: null, reason: null });
    });

    it('a muted chat with no proofs in the window and no mark is not listed; an unmuted unmarked chat is not listed', () => {
        const v = views([credited(100, { chatId: 'ok' })], [user('ok', 'ramya'), user('gone', 'ramya', { canReply: 0, payAmount: 300 })]);
        expect(v.muted).toEqual([]);
    });

    it('sorts likely-wrong (paid real money, no own fake sign anywhere) first', () => {
        const v = views([
            credited(100, { chatId: 'W1' }),
            credited(400, { chatId: 'F1', verdict: { outcome: 'credited', reasons: ['UPI_NOT_OURS'], payee: 'ours', fakeScore: 0, fakeSignals: [] } }),
            credited(300, { chatId: 'W2' }),
        ], [user('W1', 'ramya', { canReply: 0 }), user('F1', 'ramya', { canReply: 0 }), user('W2', 'ramya', { canReply: 0 })]);
        expect(v.muted.map((e) => [e.chatId, e.likelyWrong])).toEqual([['W2', true], ['W1', true], ['F1', false]]);
    });

    it('carries the audit history and per-persona canReply', () => {
        const h = [{ action: 'unmark' as const, by: 'a', reason: 'mistake', at: new Date(T0), proofIds: [] }];
        const v = views([], [user('H', 'ramya', { canReply: 0, fakePaymentAt: new Date(T0), fakePaymentHistory: h }), user('H', 'kavya', { canReply: 1 })]);
        expect(v.muted[0].history).toHaveLength(1);
        expect(v.muted[0].personas).toEqual([{ profile: 'kavya', clientId: 'kavya1', canReply: 1 }, { profile: 'ramya', clientId: 'ramya1', canReply: 0 }]);
    });
});

describe('view refused ("Refused but looks genuine")', () => {
    const genuine = (over: Record<string, unknown> = {}) => refused('fraud_ask', ['NO_REAL_REFERENCE'], { chatId: 'R', ...over });

    it('lists a refused proof that passes every genuine check, with why it was refused', () => {
        const p = genuine();
        const v = views([p], [user('R', 'ramya')]);
        expect(v.refused).toHaveLength(1);
        expect(v.refused[0]).toMatchObject({ proofId: p.proofId, chatId: 'R', username: 'uR' });
        expect(v.refused[0].refusedReason).toBe('Payment check asked for proof: NO_REAL_REFERENCE');
    });

    it.each([
        ['payee not ours', { verdict: { outcome: 'not_ours', reasons: ['NOT_PAID_TO_US'], payee: 'foreign', fakeScore: 0 } }],
        ['older than 30 min at arrival', { time: { state: 'known', epochMs: T0 - 3600_000 } }],
        ['payment time not read', { time: { state: 'unknown' } }],
        ['fake score 40', { verdict: { outcome: 'fraud_ask', reasons: [], payee: 'ours', fakeScore: 40 } }],
        ['text-proven fake code', { verdict: { outcome: 'fraud_ask', reasons: ['FAKE_TEXT'], payee: 'ours', fakeScore: 0 } }],
        ['repeat', { verdict: { outcome: 'repeat', reasons: ['REPEAT_FILE'], payee: 'ours', fakeScore: 0 } }],
        // not a finished payment to us, or refused by a fixed rule (live 2026-11-07: 9 of 11 rows were these)
        ['failed payment screenshot', { verdict: { outcome: 'fake_blocked', reasons: ['FAILED_PAYMENT_TO_SCREEN'], payee: 'ours', fakeScore: 0 } }],
        ['unfinished receipt', { verdict: { outcome: 'not_receipt', reasons: ['NOT_FINISHED'], payee: 'ours', fakeScore: 0 } }],
        ['over the ₹1,000 rule', { verdict: { outcome: 'over_limit', reasons: ['OVER_1000'], payee: 'ours', fakeScore: 0 } }],
        ['credited on another client', { verdict: { outcome: 'cross_client', reasons: ['CREDITED_ELSEWHERE'], payee: 'ours', fakeScore: 0 } }],
    ])('not genuine: %s', (_label, over) => {
        expect(ofKind(views([genuine(over)]), 'genuine')).toEqual([]);
    });

    it('skips a non-unique image and a proof credited later in the chat within 24 h', () => {
        const v1 = views([genuine({ imageSha256: 'dup' }), credited(100, { chatId: 'Z', imageSha256: 'dup' })]);
        expect(ofKind(v1, 'genuine')).toEqual([]);
        const v2 = views([genuine(), credited(100, { chatId: 'R' })]);
        expect(v2.refused).toEqual([]);
    });

    it('credited proofs never appear; a marked chat\'s refusal is no genuine one', () => {
        expect(views([credited(100, { chatId: 'R' })]).refused).toEqual([]);
        expect(ofKind(views([genuine()], [user('R', 'ramya', { fakePaymentAt: new Date(T0), canReply: 0 })]), 'genuine')).toEqual([]);
    });
});

/**
 * Refused, kind fake (owner 2026-12-30: "loosen the filters so we can get this in TG Chats ... fake or blocked or
 * refused"). Shapes from live chats of 2026-12-29: a genuine payment the bot called fake, then re-sent many times.
 */
describe('view refused, kind fake: payments the bot called fake, one per payment', () => {
    const at = (min: number) => ({ createdAt: new Date(T0 + min * 60_000), time: { state: 'known', epochMs: T0 + min * 60_000 - 60_000 } });
    const block = (reasons: string[]) => ({ ask: { kind: 'fraud', state: 'resolved', reasons, blockedAt: new Date(T0) } });
    const ask = (amount: number, reasons: string[], payee: string, over: Record<string, unknown> = {}) =>
        row({ amount, verdict: { outcome: 'fraud_ask', reasons, payee, fakeScore: 0, fakeSignals: [] }, ...over });

    it('nidhi2 shape: ₹350 UPI_NOT_OURS blocked, then same-payment re-sends: one blocked entry', () => {
        const sha = 'nidhi-350';
        const v = views([
            credited(150, { chatId: 'N', ...at(0) }),
            ask(350, ['UPI_NOT_OURS'], 'foreign', { chatId: 'N', imageSha256: sha, ...at(10), ...block(['UPI_NOT_OURS']) }),
            ask(350, ['UPI_NOT_OURS', 'SAME_PAYMENT_AS_WARNING'], 'foreign', { chatId: 'N', imageSha256: sha, ...at(14) }),
            ask(350, ['UPI_NOT_OURS', 'SAME_PAYMENT_AS_WARNING'], 'foreign', { chatId: 'N', imageSha256: sha, ...at(18) }),
        ], [user('N', 'nidhi', { clientId: 'nidhi2', canReply: 0 })]);
        expect(v.muted.map((e) => e.chatId)).toEqual(['N']);
        const fake = ofKind(v, 'fake');
        expect(fake).toHaveLength(1);
        expect(fake[0]).toMatchObject({ chatId: 'N', amount: 350, outcome: 'fraud_ask', blocked: true, blockedByBot: true, refusedReason: 'Payment check asked for proof: UPI_NOT_OURS' });
    });

    it('ramya1 shape: ₹150 PERSONA_PAYEE + UPI_NOT_OURS blocked, unblocked since, chat in check: listed, not blocked now', () => {
        const v = views([
            credited(50, { chatId: 'R1', ...at(0) }),
            ask(150, ['PERSONA_PAYEE', 'UPI_NOT_OURS'], 'persona', { chatId: 'R1', ...at(60), ...block(['PERSONA_PAYEE', 'UPI_NOT_OURS']) }),
        ], [user('R1', 'ramya')]);
        const fake = ofKind(v, 'fake');
        expect(fake.map((e) => [e.chatId, e.amount, e.blocked, e.blockedByBot])).toEqual([['R1', 150, false, true]]);
        expect(fake[0].reasons).toEqual(['PERSONA_PAYEE', 'UPI_NOT_OURS']);
    });

    it('ramya2 shape: ₹350 UTR_REUSED_OTHER_AMOUNT blocked stays; ₹50 asks credited a minute later go', () => {
        const v = views([
            credited(50, { chatId: 'R2', utr: 'UTR424242424242', ...at(0) }),
            ask(350, ['UTR_REUSED_OTHER_AMOUNT'], 'ours', { chatId: 'R2', utr: 'UTR424242424242', ...at(10), ...block(['UTR_REUSED_OTHER_AMOUNT']) }),
            ask(50, ['NO_REAL_REFERENCE', 'FAKE_WARNING_OPEN'], 'ours', { chatId: 'R2', ...at(20) }),
            credited(50, { chatId: 'R2', ...at(25) }),
        ], [user('R2', 'ramya', { clientId: 'ramya2' })]);
        expect(ofKind(v, 'fake').map((e) => [e.chatId, e.amount, e.reasons])).toEqual([['R2', 350, ['UTR_REUSED_OTHER_AMOUNT']]]);
    });

    it('not listed: credited, repeats, failed payments, not ours, other outcomes', () => {
        const v = views([
            row({ chatId: 'X', amount: 100, verdict: { outcome: 'fake_blocked', reasons: ['FAILED_PAYMENT_TO_SCREEN'], payee: 'ours', fakeScore: 0 } }),
            row({ chatId: 'X', amount: 100, verdict: { outcome: 'not_ours', reasons: ['NOT_PAID_TO_US'], payee: 'foreign', fakeScore: 0 } }),
            row({ chatId: 'X', amount: 100, verdict: { outcome: 'repeat', reasons: ['REPEAT_FILE'], payee: 'ours', fakeScore: 0 } }),
            row({ chatId: 'X', amount: 100, verdict: { outcome: 'not_receipt', reasons: ['NOT_FINISHED'], payee: 'ours', fakeScore: 0 } }),
        ]);
        expect(ofKind(v, 'fake')).toEqual([]);
    });
});

describe('review stamp (owner 2026-11-07)', () => {
    const at = new Date(T0 + 3_600_000);
    const genuine = (over: Record<string, unknown> = {}) => refused('fraud_ask', ['NO_REAL_REFERENCE'], { chatId: 'R', ...over });
    it('stampOf: the removed legacy { state: ok } shape is no stamp; a later block or ask on the row voids the stamp (it resurfaces)', () => {
        expect(stampOf({ review: { state: 'ok', by: 'x', at } as any })).toBeNull();
        expect(stampOf({ review: { decision: 'fine', at } })).toEqual({ decision: 'fine', at: at.toISOString() });
        expect(stampOf({ review: { decision: 'fake', at }, ask: { blockedAt: new Date(at.getTime() - 1) } })?.decision).toBe('fake');
        expect(stampOf({ review: { decision: 'fine', at }, ask: { blockedAt: new Date(at.getTime() + 15 * 60_000) } })).toBeNull();
        expect(stampOf({ review: { decision: 'fine', at }, ask: { openedAt: new Date(at.getTime() + 1) } })).toBeNull();
        expect(stampOf({ review: { at } as any })).toBeNull();
        expect(stampOf({})).toBeNull();
    });

    it('a check entry is stamped only when every card proof is, and a fraud block after the stamp brings it back', () => {
        const stamped = { review: { decision: 'fine', at } };
        const v1 = views([credited(600, { chatId: 'S', ...stamped }), credited(600, { chatId: 'S', ...stamped })]);
        expect(v1.check[0].stamp).toEqual({ decision: 'fine', at: at.toISOString() });
        expect(isHiddenEntry(v1.check[0])).toBe(true);
        const v2 = views([credited(600, { chatId: 'S', ...stamped }), credited(600, { chatId: 'S', ...stamped, ask: { kind: 'fraud', blockedAt: new Date(at.getTime() + 60_000) } })]);
        expect(v2.check[0].stamp).toBeNull();
    });

    it('one tab per chat: muted wins over check and refused, check over refused', () => {
        const v = views([
            credited(600, { chatId: 'A' }), genuine({ chatId: 'A' }), // canReply 0: muted only
            credited(600, { chatId: 'B' }), genuine({ chatId: 'B', createdAt: new Date(T0 + 40 * 3_600_000), time: { state: 'known', epochMs: T0 + 40 * 3_600_000 - 60_000 } }), // check only
            genuine({ chatId: 'C' }), // refused
        ], [user('A', 'ramya', { canReply: 0 })]);
        expect(v.muted.map((e) => e.chatId)).toEqual(['A']);
        expect(v.check.map((e) => e.chatId)).toEqual(['B']);
        expect(ofKind(v, 'genuine').map((e) => e.chatId)).toEqual(['C']);
    });

    it('a marked chat with no proof left is hidden (nothing to stamp)', () => {
        const v = views([], [user('Z', 'ramya', { fakePaymentAt: new Date(T0), canReply: 0 })]);
        expect(v.muted[0]).toMatchObject({ chatId: 'Z', stamp: null, noProofs: true });
        expect(isHiddenEntry(v.muted[0])).toBe(true);
    });
});

/**
 * Details page asked, not sent (owner 2026-11-23): the proof gate asked the chat for the transaction details page (an
 * open `old_time` ask, e.g. NO_UTR_VELOCITY on a ₹350 / ₹600 no-UTR receipt) and it is still unanswered ASK_UNANSWERED_MS
 * after it opened. The chat's earlier credited screenshots (every persona) go to "Check these" for a second look.
 */
describe('view check: details page asked, not sent', () => {
    const asked = (reason: string, openedAt: number, over: Record<string, unknown> = {}) =>
        row({ amount: 350, utr: undefined, createdAt: new Date(openedAt), verdict: { outcome: 'old_time', reasons: ['NO_REAL_REFERENCE', reason], payee: 'ours', fakeScore: 0, fakeSignals: [] }, ask: { kind: 'old_time', state: 'open', openedAt: new Date(openedAt), reasons: [reason] }, ...over });
    const NOW = T0 + 6 * 3_600_000;
    const ago = (min: number) => NOW - min * 60_000;
    const viewsAt = (rows: any[], users: ChatUser[] = [], now = NOW) => {
        const items = rows.map((r) => ({ row: r, c: classify(r) }));
        const byChat = new Map<string, ChatUser[]>();
        for (const u of users) byChat.set(u.chatId, [...(byChat.get(u.chatId) ?? []), u]);
        buildReviewModel(items, (chat) => (byChat.get(chat) ?? []).some((u) => !!u.fakePaymentAt), DEFAULT_REVIEW_OPTIONS);
        return buildViews(items, byChat, DEFAULT_REVIEW_OPTIONS, now);
    };
    const decision = (v: ReturnType<typeof viewsAt>, chat: string) => v.asks.find((a) => a.chatId === chat);

    it('waits 60 min: measured 2026-11-23, 14/14 answered asks came within 55 min (p50 1.9 min)', () => {
        expect(ASK_UNANSWERED_MS).toBe(60 * 60_000);
    });

    it('an unanswered ask past 60 min sends the earlier credits of every persona to check, labelled, unreviewed', () => {
        const c1 = credited(50, { chatId: 'Q', createdAt: new Date(ago(300)) });
        const c2 = credited(25, { chatId: 'Q', profile: 'kavya', clientId: 'kavya1', createdAt: new Date(ago(200)) });
        const a = asked('NO_UTR_VELOCITY', ago(61), { chatId: 'Q' });
        const v = viewsAt([c1, c2, a]);
        expect(v.check).toHaveLength(1);
        const e = v.check[0];
        expect(e.chatId).toBe('Q');
        expect(e.reasons).toEqual([{ kind: 'asked', label: 'Details page asked, not sent: NO_UTR_VELOCITY', proofId: a.proofId }]);
        expect(e.fakeSignal).toBe(false);
        expect(e.personas).toEqual(['kavya', 'ramya']);
        expect(e.pendingProofIds.sort()).toEqual([c1.proofId, c2.proofId].sort());
        expect(e.history.map((h) => h.proofId)).toEqual([c1.proofId, c2.proofId, a.proofId]);
        expect(e.stamp).toBeNull();
        expect(decision(v, 'Q')).toMatchObject({ decision: 'flagged', askProofIds: [a.proofId], earlier: 2, earlierAmount: 75 });
    });

    it('not yet 60 min: no entry (waiting)', () => {
        const v = viewsAt([credited(50, { chatId: 'W', createdAt: new Date(ago(300)) }), asked('NO_UTR_VELOCITY', ago(59), { chatId: 'W' })]);
        expect(v.check).toHaveLength(0);
        expect(decision(v, 'W')?.decision).toBe('waiting');
    });

    it('the details page was sent and credited (ask resolved): the chat leaves check (answered)', () => {
        const c1 = credited(50, { chatId: 'R2', createdAt: new Date(ago(300)) });
        const a = asked('NO_UTR_VELOCITY', ago(120), { chatId: 'R2', ask: { kind: 'old_time', state: 'resolved', openedAt: new Date(ago(120)), resolvedAt: new Date(ago(118)), reasons: ['NO_UTR_VELOCITY'] } });
        const answer = credited(350, { chatId: 'R2', createdAt: new Date(ago(118)), verdict: { outcome: 'credited', reasons: ['CONFIRMS_ASK'], payee: 'ours', fakeScore: 0, fakeSignals: [] } });
        const v = viewsAt([c1, a, answer]);
        // ₹350 is over the ₹200 line: the chat is in check for that only, never for the ask.
        expect(v.check.flatMap((e) => e.reasons.map((r) => r.kind))).toEqual(['high']);
        expect(decision(v, 'R2')?.decision).toBe('answered');
    });

    it('no credit before the ask: nothing to look at (no_credits)', () => {
        const v = viewsAt([asked('STATUS_UNKNOWN', ago(120), { chatId: 'N' })]);
        expect(v.check).toHaveLength(0);
        expect(decision(v, 'N')).toMatchObject({ decision: 'no_credits', earlier: 0 });
    });

    it('a fresh receipt credited after the ask (any persona) answers it, though tg-aut leaves the ask open (answered)', () => {
        const v = viewsAt([
            credited(50, { chatId: 'F', createdAt: new Date(ago(300)) }),
            asked('NO_UTR_VELOCITY', ago(120), { chatId: 'F' }),
            credited(25, { chatId: 'F', profile: 'kavya', clientId: 'kavya1', createdAt: new Date(ago(100)) }),
        ]);
        expect(v.check).toHaveLength(0);
        expect(decision(v, 'F')?.decision).toBe('answered');
    });

    it('two open asks, one details page credited (it closes only one ask): the other is answered by that credit too', () => {
        const a1 = asked('NO_UTR_VELOCITY', ago(130), { chatId: 'T' });
        const a2 = asked('NO_UTR_VELOCITY', ago(125), { chatId: 'T' });
        a1.ask = { ...a1.ask, state: 'resolved', resolvedAt: new Date(ago(119)) };
        const v = viewsAt([
            credited(50, { chatId: 'T', createdAt: new Date(ago(300)) }), a1, a2,
            credited(350, { chatId: 'T', createdAt: new Date(ago(119)), amount: 150, creditAmount: 150, verdict: { outcome: 'credited', reasons: ['CONFIRMS_ASK'], payee: 'ours', fakeScore: 0, fakeSignals: [] } }),
        ]);
        expect(v.check.flatMap((e) => e.reasons.map((r) => r.kind))).not.toContain('asked');
        expect(decision(v, 'T')?.decision).toBe('answered');
    });

    it('overdue at exactly 60:00, waiting 1 ms before', () => {
        const rows = [credited(50, { chatId: 'E', createdAt: new Date(ago(300)) }), asked('NO_UTR_VELOCITY', ago(60), { chatId: 'E' })];
        expect(decision(viewsAt(rows), 'E')?.decision).toBe('flagged');
        expect(decision(viewsAt(rows, [], NOW - 1), 'E')?.decision).toBe('waiting');
    });

    it('a stamp after the ask opened but before it was overdue does not count (flagged)', () => {
        const mid = { review: { decision: 'fine', at: new Date(ago(100)) } };
        const v = viewsAt([credited(50, { chatId: 'P', createdAt: new Date(ago(300)), ...mid }), asked('NO_UTR_VELOCITY', ago(120), { chatId: 'P', ...mid })]);
        expect(v.check[0].stamp).toBeNull();
        expect(isHiddenEntry(v.check[0])).toBe(false);
        expect(decision(v, 'P')?.decision).toBe('flagged');
    });

    it('a muted chat stays in the muted view only (muted)', () => {
        const v = viewsAt([credited(50, { chatId: 'M', createdAt: new Date(ago(300)) }), asked('NO_UTR_VELOCITY', ago(120), { chatId: 'M' })], [user('M', 'ramya', { canReply: 0 })]);
        expect(v.check).toHaveLength(0);
        expect(v.muted.map((e) => e.chatId)).toEqual(['M']);
        expect(decision(v, 'M')?.decision).toBe('muted');
    });

    it('a stamp from before the ask went unanswered does not count; "Genuine" after it hides the chat (stamped)', () => {
        const before = { review: { decision: 'fine', at: new Date(ago(200)) } };
        const v1 = viewsAt([credited(50, { chatId: 'S', createdAt: new Date(ago(300)), ...before }), asked('NO_UTR_VELOCITY', ago(120), { chatId: 'S' })]);
        expect(v1.check[0].stamp).toBeNull();
        expect(isHiddenEntry(v1.check[0])).toBe(false);
        expect(v1.check[0].pendingProofIds).toHaveLength(1);
        expect(decision(v1, 'S')?.decision).toBe('flagged');

        const after = { review: { decision: 'fine', at: new Date(ago(10)) } };
        const v2 = viewsAt([credited(50, { chatId: 'S', createdAt: new Date(ago(300)), ...after }), asked('NO_UTR_VELOCITY', ago(120), { chatId: 'S', ...after })]);
        expect(v2.check[0].stamp).toEqual({ decision: 'fine', at: new Date(ago(10)).toISOString() });
        expect(isHiddenEntry(v2.check[0])).toBe(true);
        expect(decision(v2, 'S')?.decision).toBe('stamped');
    });

    it('a held request (not finished, failed, ...) is not a details-page ask', () => {
        const v = viewsAt([credited(50, { chatId: 'H', createdAt: new Date(ago(300)) }), asked('NOT_FINISHED', ago(120), { chatId: 'H', ask: { kind: 'held', state: 'open', openedAt: new Date(ago(120)), reasons: ['NOT_FINISHED'] } })]);
        expect(v.check).toHaveLength(0);
        expect(v.asks).toEqual([]);
    });
});

describe('check groups: how likely fake, against a line that falls with the money at stake (owner 2026-12-26)', () => {
    const bad = (code: string, over: Record<string, unknown> = {}) => refused('fraud_ask', [code], over);
    const scored = (amount: number, fakeScore: number, over: Record<string, unknown> = {}) =>
        credited(amount, { verdict: { outcome: 'credited', reasons: [], payee: 'ours', fakeScore, fakeSignals: [] }, ...over });
    const one = (rows: any[], users: ChatUser[] = []) => views(rows, users).check[0];

    it('a big payer on several clients and personas with own transaction IDs is large, never fake', () => {
        const e = one([credited(300), credited(300, { profile: 'kavya', clientId: 'kavya1' }), credited(250, { profile: 'divya', clientId: 'divya1' })]);
        expect(e).toMatchObject({ group: 'large', fakeChance: 0 });
    });

    it('the same transaction ID in another chat is fake only when that chat was credited for it', () => {
        const utr = 'T2612251234567890';
        const chance = (first: any) => views([first, credited(50, { chatId: '2', utr })]).check.find((e) => e.chatId === '2');
        expect(chance(refused('old_time', [], { chatId: '1', utr, amount: 50 }))).toMatchObject({ group: 'weak' });
        expect(chance(credited(50, { chatId: '1', utr }))).toMatchObject({ group: 'fake' });
    });

    it('a doubtful sibling does not flag a receipt with its own ID; an edited one does, with or without an ID', () => {
        expect(one([bad('DATE_IN_FUTURE'), credited(50)]).group).toBe('weak');
        expect(one([bad('EDITED_PICTURE'), credited(50, { utr: null })]).group).toBe('fake');
        expect(one([bad('EDITED_PICTURE'), credited(50)]).group).toBe('fake');
    });

    it('an edited receipt, then a ₹200 credit with its own transaction ID, is likely fake (reported case 2026-12-26)', () => {
        // Its own ID is not proof the money came: it halves only the doubtful sibling sign, not an edited picture.
        expect(one([bad('EDITED_PICTURE'), credited(200)])).toMatchObject({ group: 'fake', fakeChance: 0.7, fakeCutoff: 0.45 });
    });

    it('own IDs still keep clean and doubtful-sibling chats under the line, up to ₹500', () => {
        expect(one([bad('DATE_IN_FUTURE'), credited(500)])).toMatchObject({ group: 'large', fakeChance: 0.13 });
        expect(one([bad('DATE_IN_FUTURE'), bad('FUTURE_TIME'), credited(200)])).toMatchObject({ group: 'weak', fakeChance: 0.13 });
        expect(one([credited(300), credited(300)])).toMatchObject({ group: 'large', fakeChance: 0 });
    });

    it('one changed amount on the credited ID is a misread; two different ones are edits, also when the first upload was not credited', () => {
        const utr = 'T2612229876543210';
        const start = () => [refused('old_time', ['OLD_RECEIPT_TIME'], { utr, amount: 50 }), credited(50, { utr })];
        expect(views([...start(), refused('old_time', [], { utr, amount: 100 })]).check).toHaveLength(0);
        expect(one([...start(), refused('old_time', [], { utr, amount: 100 }), refused('old_time', [], { utr, amount: 340 })]).group).toBe('fake');
    });

    it('an ID credited at ₹50 and credited again at ₹500 is an edit, also when its first upload was not credited; a first credit at another amount is a misread', () => {
        const utr = 'T2612229876543211';
        const first = () => refused('old_time', ['OLD_RECEIPT_TIME'], { utr, amount: 50 });
        const edited = one([first(), credited(50, { utr }), credited(500, { utr })]);
        expect(edited).toMatchObject({ group: 'fake', fakeChance: 0.7 });
        expect(one([first(), credited(500, { utr })])).toMatchObject({ group: 'large', fakeChance: 0.25 });
    });

    it('the line falls with the money: the same sign is weak at ₹50 and fake at ₹500', () => {
        expect(one([scored(50, 45)])).toMatchObject({ group: 'weak', fakeCutoff: 0.5 });
        expect(one([scored(500, 45)])).toMatchObject({ group: 'fake', fakeCutoff: 0.3 });
    });

    it('a screenshot a person called fine does not flag the next payment of the chat', () => {
        const fine = { review: { decision: 'fine', at: new Date(T0 + 9e6) } };
        expect(views([bad('EDITED_PICTURE', fine), credited(50, { ...fine, utr: null }), credited(50, { utr: null })]).check).toHaveLength(0);
    });

    it('learns from people only: Looks fine lowers a sign, a person\'s mark raises it, a payment-check mark does nothing', () => {
        const chance = (others: any[], users: ChatUser[] = []) => views([...others, scored(50, 50, { chatId: 'x' })], users).check.find((e) => e.chatId === 'x')!.fakeChance;
        const four = (over = {}) => ['a', 'b', 'c', 'd'].map((chatId) => scored(50, 50, { chatId, ...over }));
        const marks = (by: string) => ['a', 'b', 'c', 'd'].map((c) => user(c, 'ramya', { canReply: 0, fakePaymentAt: new Date(T0), fakePaymentBy: by }));
        expect(chance([])).toBe(0.5);
        expect(chance(four({ review: { decision: 'fine', at: new Date(T0 + 9e6) } }))).toBe(0.33);
        expect(chance(four(), marks('tg-chats'))).toBe(0.67);
        expect(chance(four(), marks('system:proof-gate'))).toBe(0.5);
    });
});
