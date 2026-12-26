/** GET /payment-proofs?result= (the tg-chats All tab dropdown, 2026-12-26). The window and page read are stubbed: no Mongo. */
import { BadRequestException } from '@nestjs/common';
import { PROOF_RESULTS, classify } from '../payment-proofs.classify';
import { PaymentProofsService } from '../payment-proofs.service';

const NOW = Date.parse('2026-11-03T12:00:00Z');
let seq = 0;
const row = (chatId: string, outcome: string, over: Record<string, unknown> = {}): any => {
    seq += 1;
    return {
        _id: seq.toString(16).padStart(24, '0'), chatId, profile: 'ramya', clientId: 'ramya1', telegramMsgId: seq, amount: 50,
        decision: 'ACCEPT', verdict: { outcome, reasons: [] }, createdAt: new Date(NOW - seq * 60_000), ...over,
    };
};

describe('PaymentProofsService result filter', () => {
    let service: PaymentProofsService;
    const msgs = async (q: Record<string, unknown>) => (await service.list(q as any, NOW)).items.map((i) => i.telegramMsgId);

    beforeEach(() => {
        seq = 0;
        const rows = [
            row('1', 'credited', { clientId: 'kavya1', profile: 'kavya' }), // 1
            row('1', 'repeat'), // 2: chat 1 was credited, on another persona
            row('2', 'old_time'), // 3
            row('2', 'fraud_ask'), // 4
            row('3', 'fake_blocked'), // 5
            row('3', 'not_ours'), // 6
            row('3', 'cross_client'), // 7
            row('4', 'not_receipt'), // 8
            row('4', 'over_limit'), // 9
        ];
        const find = (f: any) => ({ lean: () => ({ exec: async () => rows.filter((r) => f._id.$in.includes(r._id)) }) });
        service = new PaymentProofsService({ find } as any, {} as any);
        jest.spyOn(service as any, 'window').mockResolvedValue({ everything: rows.map((r) => ({ row: r, c: classify(r) })), chats: new Map(), truncated: false });
        jest.spyOn(service as any, 'clientHostMap').mockResolvedValue(new Map());
    });

    it('without result every proof is listed and the response has no result key', async () => {
        expect(await msgs({})).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
        expect(await service.list({}, NOW)).not.toHaveProperty('result');
    });

    it.each([
        ['credited', [1]],
        ['not_credited', [2, 3, 4, 5, 6, 7, 8, 9]],
        ['never_credited', [3, 4, 5, 6, 7, 8, 9]],
        ['details', [3]],
        ['fake', [4, 5]],
        ['not_ours', [6, 7]],
        ['repeat', [2]],
        ['not_receipt', [8]],
    ])('result=%s', async (result, want) => {
        expect(await msgs({ result })).toEqual(want);
    });

    it('never_credited still sees a credit on another client when the list is limited to one client', async () => {
        expect(await msgs({ result: 'never_credited', client: 'ramya1' })).not.toContain(2);
    });

    it('pages are filled with matching proofs, counts ignore the filter, and the filter is echoed', async () => {
        const a = await service.list({ result: 'not_credited', limit: 3 }, NOW);
        expect(a.items.map((i) => i.telegramMsgId)).toEqual([2, 3, 4]);
        expect(a.result).toBe('not_credited');
        expect(a.counts).toMatchObject({ all: 9, credited: 1, not_credited: 8 });
        expect(await msgs({ result: 'not_credited', limit: 3, cursor: a.nextCursor })).toEqual([5, 6, 7]);
        const last = await service.list({ result: 'not_receipt', limit: 1 }, NOW);
        expect(last.nextCursor).toBeNull();
    });

    it('an unknown result is refused', async () => {
        await expect(service.list({ result: 'nope' }, NOW)).rejects.toThrow(BadRequestException);
        expect(PROOF_RESULTS).toHaveLength(8);
    });
});
