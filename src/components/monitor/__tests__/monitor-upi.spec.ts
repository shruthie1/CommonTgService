import { BadRequestException, NotFoundException } from '@nestjs/common';
import { bankingTag, confirmedIdOf, textMatchedId, isLaxmiName, foldUpiRevenue, foldUpiRevenueWithCredits, idNamesOf, knownUpiIds, mainQrIds, maskUpi, matchUpi, namesOfIds, seenReceipts, UPI_PROOF_PROJECTION, UPI_RULES, UpiProofRow, upiRowItems, upiRowKey } from '../monitor-upi';
import { parseUpiRowKey, parseUpiWindow } from '../monitor.controller';
import { MonitorService } from '../monitor.service';
import { revenueBy, toCredit } from '../monitor-merge';
import { addDays, istDate, istDayStart } from '../monitor-time';

// Synthetic ids shaped like ours (bharatpe merchant, paytm QR, airtel pair that shares its last 4).
const RL = 'BHARATPE.9000012345@fbpe';
const QR_A = 'paytmqr2810050501011abcdefgh9q@paytm';
const QR_B = 'paytmqr2810050501011zyxwvuts7k@paytm';
const GP_LONG = 'lakshmistores@airtel';
const GP_SHORT = 'stores@airtel';
const upiDocs = [{ _id: 'x', paytm1: RL, qrId: QR_A, qrId1: QR_B, gpay2: GP_SHORT, extra: [GP_LONG], note: 'no id' }];
const clients = [
  { clientId: 'c1', qrId: RL, gpayId: GP_LONG },
  { clientId: 'c2', qrId: RL, gpayId: GP_SHORT },
  { clientId: 'c3', qrId: QR_A, gpayId: GP_SHORT },
  { clientId: 'c4', qrId: 'unused9999@ptys', gpayId: null },
];
const known = knownUpiIds(upiDocs, clients);
const normalise = (v: string) => v.toLowerCase();
const p = (over: Partial<UpiProofRow>): UpiProofRow => ({ chatId: 'u1', clientId: 'c1', creditAmount: 100, ...over });

/**
 * Postgres double for the UPI table (owner 2026-12-20: the table reads payment_event_owner, as the cards do): the ledger
 * rows tg-aut writes for these credited proofs (chat, client, amount, proof id, ts = servedAt). A proof with no proof id
 * gets one so the row links back to it. `fake` chats are cheat_flagged; Uncredit-done proofs are voided rows.
 */
function ledgerPg(proofs: any[], opts: { fake?: string[] } = {}) {
  proofs.forEach((x, i) => { if (!x.proofId && !x.telegramMsgId) x.proofId = `t${i}-${String(x.chatId)}`; });
  const fake = new Set(opts.fake ?? []);
  const rows = proofs.filter((x) => x.servedAt).map((x) => {
    const amount = Number(x.creditAmount ?? x.amount);
    const chat = String(x.chatId);
    return {
      client_id: x.clientId ?? null, ts: new Date(x.servedAt), chat_id: chat, amount,
      proof_id: x.proofId ?? `${x.clientId}-${chat}-${x.telegramMsgId}`,
      owner_amount: fake.has(chat) ? 0 : amount, cheat_flagged: fake.has(chat), voided: x.uncredited?.state === 'done',
    };
  });
  const sqls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    sqls,
    rows,
    isEnabled: () => true,
    query: async (sql: string, params: unknown[]) => {
      sqls.push({ sql, params });
      if (!sql.includes('monitor.upi_pay')) return [];
      const [a, b] = params.map((v) => Date.parse(String(v)));
      return rows.filter((r) => r.ts.getTime() >= a && r.ts.getTime() < b);
    },
  };
}

describe('monitor-upi masking', () => {
  it('keeps only the last 4 of the local part plus the handle', () => {
    expect(maskUpi(RL)).toBe('****2345@fbpe');
    expect(maskUpi(`${QR_A}&mc=1`)).toBe('****gh9q@paytm');
    expect(maskUpi('ABCD 1234')).toBe('****1234');
  });

  it('a folded response carries no full id, no chat id and no payee name', () => {
    const out = foldUpiRevenue({
      proofs: [p({ chatId: '7712345678', payeeUpiId: RL, payeeName: 'Mrs RAVVA LAKSHMI' }), p({ chatId: '7798765432', payeeUpiId: 'someone@ybl', payeeName: 'Priya Sharma' })],
      fakeChats: new Set(),
      upiDocs,
      clients,
    });
    const text = JSON.stringify(out);
    for (const secret of [RL.toLowerCase(), '9000012345', 'someone', '7712345678', '7798765432', 'ravva', 'priya', QR_A.toLowerCase()]) expect(text.toLowerCase()).not.toContain(secret);
  });

  it('never projects image; of ocr only the receipt text', () => {
    expect(Object.keys(UPI_PROOF_PROJECTION).filter((k) => /image|ocr/i.test(k))).toEqual(['ocr.precheckText']);
  });
});

describe('monitor-upi matching', () => {
  it('exact, case and spaces and QR suffix ignored', () => {
    expect(matchUpi(' bharatpe.9000012345@FBPE ', known)).toBe(RL.toLowerCase());
    expect(matchUpi(`${QR_A}&tn=x`, known)).toBe(QR_A.toLowerCase());
  });

  it('a cut or partial id maps to the one id containing it', () => {
    expect(matchUpi('9000012345@fbpe', known)).toBe(RL.toLowerCase());
    expect(matchUpi('.9000012345@fbpe', known)).toBe(RL.toLowerCase());
    expect(matchUpi('bharatpe9000012345@f bpe', known)).toBe(RL.toLowerCase());
    expect(matchUpi('paytmqr2810050501011abcd...', known)).toBe(QR_A.toLowerCase());
    expect(matchUpi('gh9q@pa...', known)).toBe(QR_A.toLowerCase());
  });

  it('a masked id maps when its visible characters fit one id in place', () => {
    expect(matchUpi('bharatpe.******2345@fbpe', known)).toBe(RL.toLowerCase());
    expect(matchUpi('bharatpe.······2345@fbpe', known)).toBe(RL.toLowerCase());
    expect(matchUpi('paytmqr********01011abcdefgh9q@paytm', known)).toBe(QR_A.toLowerCase());
    expect(matchUpi('paytmqr........01011abcdefgh9q@paytm', known)).toBe(QR_A.toLowerCase());
    expect(matchUpi('paytmqr…1zyx…', known)).toBe(QR_B.toLowerCase());
    expect(matchUpi('....gh9q@paytm', known)).toBe(QR_A.toLowerCase());
    expect(matchUpi('******2345@fbpe', known)).toBe(RL.toLowerCase());
    expect(matchUpi(`${QR_A}...`, known)).toBe(QR_A.toLowerCase());
    // visible part fits two ids, or nothing, or too little shows
    expect(matchUpi('paytmqr********0101…@paytm', known)).toBeNull();
    expect(matchUpi('bharatpe.******9999@fbpe', known)).toBeNull();
    expect(matchUpi('ab******@fbpe', known)).toBeNull();
  });

  it('an OCR typo within 2 edits maps; a shared prefix or ambiguous piece does not', () => {
    expect(matchUpi('paytmqr2810050501011abcdefgh90@paytm', known)).toBe(QR_A.toLowerCase());
    expect(matchUpi('paytmqr281005050101@paytm', known)).toBeNull();
    expect(matchUpi('stores@airtel', known)).toBe(GP_SHORT);
    expect(matchUpi('ores@airtel', known)).toBeNull();
    expect(matchUpi('v0@paytm', known)).toBeNull();
    expect(matchUpi('someone@ybl', known)).toBeNull();
    expect(matchUpi(null, known)).toBeNull();
  });

  it('banking-name tag is the initials of our name read', () => {
    expect(bankingTag('Mrs RAVVA LAKSHMI')).toBe('RL');
    expect(bankingTag('LAKSHMI\nSTORES')).toBe('LS');
    expect(bankingTag('Paid Girls Community')).toBe('GC');
    expect(bankingTag('REDDYGIRL')).toBe('RG');
    expect(bankingTag('Priya')).toBeNull();
  });
});

describe('foldUpiRevenue', () => {
  const proofs: UpiProofRow[] = [
    p({ chatId: 'a', payeeUpiId: RL, payeeName: 'Mrs RAVVA LAKSHMI', creditAmount: 200 }),
    p({ chatId: 'a', payeeUpiId: '9000012345@fbpe', creditAmount: 50 }),
    p({ chatId: 'b', payeeUpiId: RL, creditAmount: 100 }),
    p({ chatId: 'c', payeeUpiId: QR_A, payeeName: 'Girls Community', creditAmount: 300 }),
    p({ chatId: 'd', payeeUpiId: GP_LONG, payeeName: 'LAKSHMI STORES', creditAmount: 25 }),
    p({ chatId: 'e', payeeUpiId: GP_SHORT, creditAmount: 75 }),
    p({ chatId: 'f', payeeUpiId: null, payeeName: 'Reddy Girl', creditAmount: 40 }),
    p({ chatId: 'g', payeeUpiId: 'someone@ybl', creditAmount: 10 }),
    p({ chatId: 'h', payeeUpiId: undefined, creditAmount: null, amount: 60 }),
    // excluded
    p({ chatId: 'fake', payeeUpiId: RL, creditAmount: 500 }),
    p({ chatId: 'big', payeeUpiId: RL, creditAmount: 1000 }),
    p({ chatId: 'void', payeeUpiId: RL, creditAmount: 99, uncredited: { state: 'done' } }),
  ];
  const out = foldUpiRevenue({ proofs, fakeChats: new Set(['fake']), upiDocs, clients });
  const row = (id: string | null) => out.rows.find((r) => r.id === id)!;

  it('one row per id, ids of the same account apart, sorted by ₹ desc, other then "UPI not shown" last', () => {
    expect(out.rows.map((r) => [r.id ?? r.key, r.rupees])).toEqual([
      ['****2345@fbpe', 350],
      ['****gh9q@paytm', 300],
      ['****ores@airtel (6 ch)', 75],
      ['****ores@airtel (13 ch)', 25],
      ['****9999@ptys', 0],
      ['other', 10],
      ['noupi', 100],
    ]);
  });

  it('counts payers as distinct chats and credits as rows; tag from the banking name read, main QR ids only', () => {
    expect(row('****2345@fbpe')).toMatchObject({ payers: 2, credits: 3, tag: 'RL', kind: 'qr', qrClients: ['c1', 'c2'], gpayClients: [] });
    expect(row('****gh9q@paytm')).toMatchObject({ tag: 'GC', qrClients: ['c3'] });
    expect(row('****ores@airtel (6 ch)')).toMatchObject({ kind: 'gpay', tag: null, gpayClients: ['c2', 'c3'] });
    // A "LAKSHMI STORES" read on a gpay-only id gives no tag (noisy on low-count gpay ids, owner 2026-11-22).
    expect(row('****ores@airtel (13 ch)')).toMatchObject({ kind: 'gpay', tag: null, gpayClients: ['c1'] });
    expect(row(null)).toMatchObject({ key: 'other', kind: 'other', reason: 'foreign', tag: null, credits: 1, payers: 1, qrClients: [], gpayClients: [] });
    // No id read, nothing matched (RG read once: no name for any id yet; no name at all).
    expect(out.rows.find((r) => r.key === 'noupi')).toMatchObject({ kind: 'other', reason: 'no_upi', id: null, credits: 2, payers: 2, nameRupees: 0 });
  });

  it('total equals the sum of rows; exclusions follow the owner revenue rules', () => {
    expect(out.total).toEqual({ rupees: 860, payers: 8, credits: 9 });
    expect(out.rows.reduce((a, r) => a + r.rupees, 0)).toBe(out.total.rupees);
    expect(out.excluded).toEqual({ fakeRupees: 500, fakeCredits: 1, bigRupees: 1000, bigCredits: 1, voidedCredits: 1 });
    expect(out.idsWithCredits).toBe(4);
    expect(row('****2345@fbpe').share).toBeCloseTo(350 / 860, 4);
    expect(out.rows.reduce((a, r) => a + r.share, 0)).toBeCloseTo(1, 3);
  });

  it('main QR ids are client qrIds plus qrId* keys of the upi-ids doc; a doc qrId with no client still gets a tag', () => {
    expect([...mainQrIds(upiDocs, clients)].sort()).toEqual([normalise(QR_A), normalise(QR_B), normalise(RL), 'unused9999@ptys'].sort());
    const res = foldUpiRevenue({
      proofs: [
        p({ chatId: 'x', payeeUpiId: QR_B, payeeName: 'Reddy Girl', creditAmount: 30 }),
        p({ chatId: 'y', payeeUpiId: GP_SHORT, payeeName: 'Ravva Lakshmi', creditAmount: 20 }),
      ],
      fakeChats: new Set(),
      upiDocs,
      clients,
    });
    expect(res.rows.find((r) => r.id === '****ts7k@paytm')).toMatchObject({ kind: 'listed', tag: 'RG', rupees: 30 });
    expect(res.rows.find((r) => r.id === '****ores@airtel')).toMatchObject({ kind: 'gpay', tag: null, rupees: 20 });
  });

  it('an empty window gives ₹0 qrId rows and share 0', () => {
    const empty = foldUpiRevenue({ proofs: [], fakeChats: new Set(), upiDocs, clients });
    expect(empty.total).toEqual({ rupees: 0, payers: 0, credits: 0 });
    expect(empty.rows.every((r) => r.share === 0 && r.kind === 'qr')).toBe(true);
    expect(empty.rows.map((r) => r.id).sort()).toEqual(['****2345@fbpe', '****9999@ptys', '****gh9q@paytm']);
  });
});

describe('name match: credits with no id read go to an id of the banking name read', () => {
  // Two GC ids (like ****68em@ptys and ****sx4o@paytm), one RG id, two LS ids; accounts come from matched receipts.
  const GC1 = 'paytmqr281005050101gcone68em@ptys';
  const GC2 = 'paytmqr281005050101gctwosx4o@paytm';
  const RG1 = 'paytmqr281005050101rgonet4m9@paytm';
  const LS1 = 'paytmqr281005050101lsone9jv0@paytm';
  const LS2 = 'lakshmi.3365-10@waaxis';
  const MIX = 'mixedname@jio';
  const docs = [{ qrId: GC1, qrId1: GC2, qrId2: RG1, qrId3: LS1, gpay: LS2, gpay1: MIX }];
  const cl = [
    { clientId: 'onGc1', qrId: GC1, gpayId: LS2 },
    { clientId: 'onGc2', qrId: GC2, gpayId: LS2 },
    { clientId: 'gpayGc2', qrId: RG1, gpayId: GC2 },
    { clientId: 'onRg', qrId: RG1, gpayId: MIX },
  ];
  const seen = (id: string, name: string, n: number) => Array.from({ length: n }, (_, i) => p({ chatId: `s-${id}-${i}`, payeeUpiId: id, payeeName: name, creditAmount: 10 }));
  const history: UpiProofRow[] = [
    ...seen(GC1, 'Girls Community', 3), ...seen(GC2, 'GIRLS COMMUNITY', 2), ...seen(RG1, 'Reddy Girl', 2),
    ...seen(LS1, 'Lakshmi Stores', 2), ...seen(LS2, 'LAKSHMI STORES', 2),
    p({ chatId: 'm1', payeeUpiId: MIX, payeeName: 'Ravva Lakshmi' }), p({ chatId: 'm2', payeeUpiId: MIX, payeeName: 'Reddy Girl' }),
  ];
  const knownIds = knownUpiIds(docs, cl);
  const names = idNamesOf(seenReceipts(history, knownIds), new Map());

  it('an id carries the one name read on its receipts, 2+ reads', () => {
    expect([...names.get(GC1)!]).toEqual(['GC']);
    expect([...names.get(GC2)!]).toEqual(['GC']);
    expect([...names.get(RG1)!]).toEqual(['RG']);
    expect(names.has(MIX)).toBe(false); // RL once and RG once: no name
    expect(idNamesOf(seenReceipts(seen(RG1, 'Reddy Girl', 1), knownIds), new Map()).has(RG1)).toBe(false); // one read is not enough
  });

  const today: UpiProofRow[] = [
    p({ chatId: 't1', clientId: 'onGc1', payeeUpiId: null, payeeName: 'Girls Community', creditAmount: 100 }),
    p({ chatId: 't2', clientId: 'onGc2', payeeUpiId: undefined, payeeName: 'Girls Community', creditAmount: 50 }),
    p({ chatId: 't3', clientId: 'onRg', payeeUpiId: null, payeeName: 'Girls Community', creditAmount: 40 }),
    p({ chatId: 't4', clientId: 'onGc1', payeeUpiId: null, payeeName: null, creditAmount: 30 }),
    p({ chatId: 't5', clientId: 'onGc1', payeeUpiId: 'someone@ybl', payeeName: 'Reddy Girl', creditAmount: 20 }),
    p({ chatId: 't6', clientId: 'onGc1', payeeUpiId: GC1, payeeName: 'Girls Community', creditAmount: 200 }),
  ];
  // Each id has its own label (a guess needs one).
  const labels = [{ upiId: GC1, label: 'GA' }, { upiId: GC2, label: 'GB' }, { upiId: RG1, label: 'RG' }];
  const out = foldUpiRevenue({ proofs: today, accountProofs: [...history, ...today], fakeChats: new Set(), upiDocs: docs, clients: cl, labels });
  const row = (key: string) => out.rows.find((r) => r.key === key)!;

  it('GC client on 68em -> 68em, GC client on sx4o -> sx4o, as likely; no client id carries the name, or no name: not placed; total unchanged', () => {
    expect(row('lGA')).toMatchObject({ rupees: 200, credits: 1, likely: { rupees: 100, credits: 1 }, nameRupees: 100, nameCredits: 1 });
    expect(row('lGB')).toMatchObject({ rupees: 0, credits: 0, likely: { rupees: 50, credits: 1 } });
    // Foreign id read with the RG name: stays foreign, never guessed.
    expect(row('lRG')).toMatchObject({ rupees: 0, likely: { rupees: 0, credits: 0 } });
    expect(row('other')).toMatchObject({ kind: 'other', reason: 'foreign', rupees: 20, credits: 1, likely: { rupees: 0, credits: 0 } });
    expect(row('noupi')).toMatchObject({ kind: 'other', reason: 'no_upi', rupees: 70, credits: 2 });
    expect(out.likely).toEqual({ rupees: 150, credits: 2 });
    expect(out.nameMatched).toEqual({ rupees: 150, credits: 2 });
    expect(out.total.rupees).toBe(440);
    expect(out.rows.reduce((a, r) => a + r.rupees + r.likely.rupees, 0)).toBe(out.total.rupees);
  });

  it('names default to the window rows when no history is passed', () => {
    const solo = foldUpiRevenue({ proofs: today, fakeChats: new Set(), upiDocs: docs, clients: cl, labels });
    expect(solo.likely).toEqual({ rupees: 0, credits: 0 }); // GC1 read once in the window: no name yet
  });

  describe('an id with fewer than 2 name reads carries the banking name of its label', () => {
    const NEW = 'paytm.newrgzt2u@pty';
    const onNew = [{ clientId: 'onNew', qrId: NEW }];
    const fold = (label: string, payeeName: string, accountProofs: UpiProofRow[] = []) => {
      const proofs = [p({ chatId: 'n1', clientId: 'onNew', payeeUpiId: null, payeeName, creditAmount: 150 })];
      return foldUpiRevenue({ proofs, accountProofs: [...accountProofs, ...proofs], fakeChats: new Set(), upiDocs: [{ acc: NEW }], clients: onNew, labels: [{ upiId: NEW, label }] });
    };

    it('a "Reddy GIRL" receipt with no id counts on the new RG id', () => {
      const r = fold('RG', 'Reddy GIRL');
      expect(r.likely).toEqual({ rupees: 150, credits: 1 });
      expect(r.rows.find((x) => x.key === 'lRG')).toMatchObject({ rupees: 0, likely: { rupees: 150, credits: 1 } });
      expect(r.total.rupees).toBe(150);
    });

    it('a numbered label works (GC2 -> Girls Community)', () => {
      expect(fold('GC2', 'Girls Community').likely.rupees).toBe(150);
    });

    it('another banking name, or a label that is no banking name, is not placed', () => {
      expect(fold('RG', 'Girls Community').likely.rupees).toBe(0);
      expect(fold('XY', 'Reddy Girl').likely.rupees).toBe(0);
    });

    it('2+ name reads win over the label', () => {
      expect(fold('RG', 'Reddy Girl', seen(NEW, 'Girls Community', 2)).likely.rupees).toBe(0);
      expect(fold('RG', 'Girls Community', seen(NEW, 'Girls Community', 2)).likely.rupees).toBe(150);
    });
  });

  it('the seen cut-off "Ravva Laksh..." counts as RL', () => {
    expect(bankingTag('Mrs Ravva Laksh...')).toBe('RL');
    expect(bankingTag('Ravva Laksh')).toBeNull();
  });
});

describe('GET /monitor/upi-revenue', () => {
  it('window is today|7d, default today', () => {
    expect(parseUpiWindow(undefined)).toBe('today');
    expect(parseUpiWindow('7d')).toBe('7d');
    expect(() => parseUpiWindow('30d')).toThrow(BadRequestException);
  });

  it('credits from Postgres payment_event_owner; Mongo reads secondaryPreferred, no writes, no image/ocr, masks ids', async () => {
    const reads: Array<{ coll: string; filter: any; opts: any }> = [];
    const data: Record<string, any[]> = {
      paymentProofs: [{ chatId: '7712345678', payeeUpiId: RL, payeeName: 'Mrs RAVVA LAKSHMI', creditAmount: 150, servedAt: new Date() }],
      'upi-ids': upiDocs,
      clients,
      userData: [],
    };
    const writes = jest.fn();
    const connection = {
      collection: (coll: string) => ({
        find: (filter: any, opts: any) => {
          reads.push({ coll, filter, opts });
          return { toArray: async () => data[coll] ?? [] };
        },
        aggregate: writes,
        updateOne: writes,
        insertOne: writes,
        deleteMany: writes,
      }),
    };
    const pg = ledgerPg(data.paymentProofs);
    const svc = new MonitorService(pg as any, connection as any, {} as any);
    svc.prewarmDelayMs = -1;
    const res: any = await svc.upiRevenue('today');
    expect(writes).not.toHaveBeenCalled();
    // Credits from Postgres (one read-only SELECT of payment_event_owner); Mongo only for the payee read and config.
    expect(reads.map((r) => r.coll).sort()).toEqual(['clients', 'paymentProofs', 'upi-ids', 'upi-labels']);
    expect(pg.sqls.map((q) => q.sql.trim().split(/\s+/).slice(0, 4).join(' '))).toEqual(['/* monitor.upi_pay */ SELECT']);
    expect(pg.sqls[0].sql).toContain('payment_event_owner');
    expect(res.source).toBe('payment_event_owner');
    expect(res.noProof).toEqual({ rupees: 0, credits: 0 });
    for (const r of reads) expect(r.opts.readPreference).toBe('secondaryPreferred');
    const proofRead = reads.find((r) => r.coll === 'paymentProofs')!;
    expect(proofRead.filter.servedAt.$gte).toBeInstanceOf(Date);
    expect(Object.keys(proofRead.opts.projection).filter((k) => /image|ocr/i.test(k))).toEqual(['ocr.precheckText']);
    expect(res.rows[0]).toMatchObject({ id: '****2345@fbpe', rupees: 150, tag: 'RL' });
    expect(JSON.stringify(res)).not.toContain('7712345678');
    expect(res.window).toBe('today');
    expect(res.from).toBe(res.to);
    expect(res.nameMatched).toEqual({ rupees: 0, credits: 0 });
  });

  it('a chat marked fake in Postgres (web or Telegram) is out, the cards\' rule; no userData / webChatUsers read', async () => {
    const reads: any[] = [];
    const now = new Date();
    const data: Record<string, any[]> = {
      paymentProofs: [
        { chatId: 'web_u_df52', payeeUpiId: RL, payeeName: 'Mrs RAVVA LAKSHMI', creditAmount: 300, servedAt: now },
        { chatId: 'web_u_ok01', payeeUpiId: RL, payeeName: 'Mrs RAVVA LAKSHMI', creditAmount: 50, servedAt: now },
        { chatId: '7712345678', payeeUpiId: RL, payeeName: 'Mrs RAVVA LAKSHMI', creditAmount: 100, servedAt: now },
        { chatId: '7700000099', payeeUpiId: RL, payeeName: 'Mrs RAVVA LAKSHMI', creditAmount: 70, servedAt: now },
      ],
      'upi-ids': upiDocs,
      clients,
    };
    const connection = { collection: (coll: string) => ({ find: (filter: any, opts: any) => { reads.push({ coll, filter, opts }); return { toArray: async () => data[coll] ?? [] }; } }) };
    const svc = new MonitorService(ledgerPg(data.paymentProofs, { fake: ['web_u_df52', '7700000099'] }) as any, connection as any, {} as any);
    svc.prewarmDelayMs = -1;
    const res: any = await svc.upiRevenue('today');
    expect(res.total).toEqual({ rupees: 150, payers: 2, credits: 2 });
    expect(res.excluded).toMatchObject({ fakeRupees: 370, fakeCredits: 2 });
    expect(reads.some((r) => r.coll === 'webChatUsers' || r.coll === 'userData')).toBe(false);
  });

  it('reads 7 days of proofs for the account history but counts only the window', async () => {
    const reads: any[] = [];
    const old = new Date(Date.now() - 3 * 86_400_000);
    const data: Record<string, any[]> = {
      paymentProofs: [
        { chatId: 'h1', clientId: 'c3', payeeUpiId: QR_A, payeeName: 'Girls Community', creditAmount: 10, servedAt: old },
        { chatId: 'h2', clientId: 'c3', payeeUpiId: QR_A, payeeName: 'Girls Community', creditAmount: 10, servedAt: old },
        { chatId: 'n1', clientId: 'c3', payeeUpiId: null, payeeName: 'Girls Community', creditAmount: 70, servedAt: new Date() },
      ],
      'upi-ids': upiDocs,
      'upi-labels': [{ upiId: QR_A, label: 'GC' }],
      clients,
      userData: [],
    };
    const connection = { collection: (coll: string) => ({ find: (filter: any, opts: any) => { reads.push({ coll, filter, opts }); return { toArray: async () => data[coll] ?? [] }; } }) };
    const svc = new MonitorService(ledgerPg(data.paymentProofs) as any, connection as any, {} as any);
    svc.prewarmDelayMs = -1;
    const res: any = await svc.upiRevenue('today');
    const proofRead = reads.find((r) => r.coll === 'paymentProofs');
    expect(Date.now() - proofRead.filter.servedAt.$gte.getTime()).toBeGreaterThan(6 * 86_400_000);
    // Rows live 60 days (owner 2026-12-01): the read is by servedAt only; a createdAt bound would drop a row
    // served days after it was created.
    expect(proofRead.filter.createdAt).toBeUndefined();
    expect(res.total.rupees).toBe(70);
    expect(res.likely).toEqual({ rupees: 70, credits: 1 });
    expect(res.rows.find((r: any) => r.key === 'lGC')).toMatchObject({ rupees: 0, likely: { rupees: 70, credits: 1 } });
  });
});

describe('drill-down: the credits of each row (GET /monitor/upi-revenue/items)', () => {
  const GC_ONE = 'gcsingle1234@ptys';
  const docs = [{ _id: 'x', qrId: RL, gp: GC_ONE }];
  const cl = [{ clientId: 'c1', qrId: RL, gpayId: null }, { clientId: 'c5', qrId: GC_ONE, gpayId: null }];
  const t = (h: number) => new Date(Date.UTC(2026, 10, 22, h));
  const proofs: UpiProofRow[] = [
    p({ chatId: 'a', proofId: 'c1-a-1', telegramMsgId: 1, payeeUpiId: RL, payeeName: 'Mrs RAVVA LAKSHMI', creditAmount: 200, servedAt: t(1), verdict: { outcome: 'credited' } }),
    p({ chatId: 'b', proofId: 'c1-b-2', telegramMsgId: 2, payeeUpiId: RL, payeeName: 'Ravva Lakshmi', creditAmount: 100, servedAt: t(3), verdict: { outcome: 'credited' } }),
    p({ chatId: 'c', proofId: 'c1-c-3', payeeUpiId: null, payeeName: 'Ravva Lakshmi', creditAmount: 50, servedAt: t(2) }),
    p({ chatId: 'd', clientId: 'c5', payeeUpiId: GC_ONE, payeeName: 'Girls Community', creditAmount: 30, servedAt: t(4) }),
    p({ chatId: 'd2', clientId: 'c5', payeeUpiId: GC_ONE, payeeName: 'Girls Community', creditAmount: 20, servedAt: t(4) }),
    p({ chatId: 'e', payeeUpiId: 'stranger9876@ybl', payeeName: 'Priya Sharma', creditAmount: 70, servedAt: t(5) }),
    p({ chatId: 'f', payeeUpiId: null, payeeName: null, creditAmount: 15, servedAt: t(6) }),
    p({ chatId: 'fake', payeeUpiId: RL, creditAmount: 500, servedAt: t(7) }),
    p({ chatId: 'big', payeeUpiId: RL, creditAmount: 1000, servedAt: t(7) }),
    p({ chatId: 'void', payeeUpiId: RL, creditAmount: 99, uncredited: { state: 'done' }, servedAt: t(7) }),
  ];
  const labels = [{ upiId: RL, label: 'RL' }];
  const { fold, credits } = foldUpiRevenueWithCredits({ proofs, fakeChats: new Set(['fake']), upiDocs: docs, clients: cl, labels });
  const all = () => [...fold.rows, ...fold.rows.flatMap((r) => r.upis ?? [])];

  it('every row, the other row and likely included, is exactly the sum of its items', () => {
    expect(fold.rows.length).toBeGreaterThanOrEqual(3);
    for (const row of all()) {
      const items = upiRowItems(credits, row.key);
      const sure = items.filter((i) => i.rule !== 'qr');
      const guess = items.filter((i) => i.rule === 'qr');
      expect(sure.reduce((s, i) => s + i.rupees, 0)).toBe(row.rupees);
      expect(sure.length).toBe(row.credits);
      expect({ rupees: guess.reduce((s, i) => s + i.rupees, 0), credits: guess.length }).toEqual(row.likely);
      expect(new Set(items.map((i) => i.chatId)).size).toBe(row.payers);
      expect(guess.reduce((s, i) => s + i.rupees, 0)).toBe(row.nameRupees);
    }
    expect(credits.length).toBe(fold.total.credits);
    expect(credits.reduce((s, c) => s + c.rupees, 0)).toBe(fold.total.rupees);
  });

  it('RL row: exact-id items plus the likely one, newest first; other row holds the foreign and the unread', () => {
    const rl = fold.rows.find((r) => r.key === 'lRL')!.upis![0];
    expect(rl).toMatchObject({ id: '****2345@fbpe', rupees: 300, credits: 2, likely: { rupees: 50, credits: 1 }, nameRupees: 50 });
    const items = upiRowItems(credits, rl.key, new Map([['c1', 'https://c1.example']]));
    expect(items.map((i) => [i.chatId, i.match, i.rupees])).toEqual([['b', 'id', 100], ['c', 'name', 50], ['a', 'id', 200]]);
    expect(items[2]).toMatchObject({ proofId: 'c1-a-1', telegramMsgId: 1, payeeUpi: '****2345@fbpe', payeeTag: 'RL', payeeNameRead: true, legacy: false, clientHost: 'https://c1.example', servedAt: t(1).toISOString() });
    expect(items[1]).toMatchObject({ payeeUpi: null, legacy: true, telegramMsgId: null });
    const other = fold.rows.find((r) => r.key === 'other')!;
    expect(other).toMatchObject({ kind: 'other', reason: 'foreign' });
    const o = upiRowItems(credits, 'other');
    expect(o.map((i) => [i.chatId, i.match, i.rule, i.payeeUpi, i.payeeTag, i.payeeNameRead])).toEqual([['e', 'none', null, '****9876@ybl', null, true]]);
    expect(o.reduce((s, i) => s + i.rupees, 0)).toBe(other.rupees);
    const n = upiRowItems(credits, 'noupi');
    expect(n.map((i) => [i.chatId, i.match, i.rule, i.payeeUpi, i.payeeNameRead])).toEqual([['f', 'none', null, null, false]]);
    expect(items.map((i) => i.rule)).toEqual(['id', 'qr', 'id']);
  });

  it('items never carry a full id or a payee name; keys are stable and not the id', () => {
    const text = JSON.stringify(fold.rows.map((r) => upiRowItems(credits, r.key)));
    for (const secret of [RL.toLowerCase(), '9000012345', 'stranger', 'priya', 'ravva', 'girls', GC_ONE]) expect(text.toLowerCase()).not.toContain(secret);
    expect(upiRowKey(RL.toLowerCase())).toMatch(/^u[0-9a-f]{12}$/);
    expect(upiRowKey(RL.toLowerCase())).toBe(all().find((r) => r.id === '****2345@fbpe')!.key);
    expect(upiRowKey(null)).toBe('other');
    expect(parseUpiRowKey('other')).toBe('other');
    expect(parseUpiRowKey(upiRowKey('x@y'))).toMatch(/^u/);
    expect(() => parseUpiRowKey('****2345@fbpe')).toThrow(BadRequestException);
    expect(() => parseUpiRowKey(undefined)).toThrow(BadRequestException);
  });

  it('2026-11-27 payeeIdOurs: true when the payee id read is one of ours, also on Laxmi-row items', () => {
    const lx = [
      p({ chatId: 'lx1', payeeUpiId: RL, payeeName: 'Laxmi Devi', creditAmount: 40, servedAt: t(8) }),
      p({ chatId: 'lx2', payeeUpiId: 'stranger9876@ybl', payeeName: 'Laxmi Devi', creditAmount: 30, servedAt: t(9) }),
      p({ chatId: 'lx3', payeeUpiId: null, payeeName: 'Laxmi Devi', creditAmount: 20, servedAt: t(10) }),
    ];
    const r = foldUpiRevenueWithCredits({ proofs: [...proofs, ...lx], fakeChats: new Set(['fake']), upiDocs: docs, clients: cl, labels });
    expect(upiRowItems(r.credits, 'laxmi').map((i) => [i.chatId, i.payeeIdOurs])).toEqual([['lx3', false], ['lx2', false], ['lx1', true]]);
    const rl = r.fold.rows.find((x) => x.key === 'lRL')!;
    expect(upiRowItems(r.credits, rl.key).map((i) => [i.chatId, i.match, i.payeeIdOurs])).toEqual([['b', 'id', true], ['c', 'name', false], ['a', 'id', true]]);
    expect(upiRowItems(r.credits, 'other').every((i) => i.payeeIdOurs === false)).toBe(true);
  });

  it('the table response carries keys and no items', () => {
    expect(foldUpiRevenue({ proofs, fakeChats: new Set(), upiDocs: docs, clients: cl })).not.toHaveProperty('credits');
  });
});

describe('GET /monitor/upi-revenue/items (service)', () => {
  const mk = (data: Record<string, any[]>, reads: any[] = []) => {
    // userData answers the fake-chat read with nothing (no chat marked fake) and the username read with its rows.
    const rowsOf = (coll: string, filter: any) => (coll === 'userData' && filter?.fakePaymentAt ? [] : data[coll] ?? []);
    const connection = { collection: (coll: string) => ({ find: (filter: any, opts: any) => { reads.push({ coll, filter, opts }); return { toArray: async () => rowsOf(coll, filter) }; } }) };
    const svc = new MonitorService(ledgerPg(data.paymentProofs) as any, connection as any, {} as any);
    svc.prewarmDelayMs = -1;
    return svc;
  };
  const now = () => new Date();
  const data = (): Record<string, any[]> => ({
    paymentProofs: [
      { chatId: '7712345678', clientId: 'c1', profile: 'p1', proofId: 'c1-7712345678-5', telegramMsgId: 5, payeeUpiId: RL, payeeName: 'Mrs RAVVA LAKSHMI', creditAmount: 150, servedAt: now(), verdict: { outcome: 'credited' } },
      { chatId: '7700000001', clientId: 'c3', profile: 'p3', payeeUpiId: null, payeeName: 'Girls Community', creditAmount: 40, servedAt: now() },
      { chatId: '7700000002', clientId: 'c3', profile: 'p3', payeeUpiId: QR_A, payeeName: 'Girls Community', creditAmount: 60, servedAt: now() },
      { chatId: '7700000003', clientId: 'c3', profile: 'p3', payeeUpiId: QR_A, payeeName: 'Girls Community', creditAmount: 60, servedAt: now() },
      { chatId: '7700000009', clientId: 'c2', profile: 'p2', payeeUpiId: 'x@ybl', creditAmount: 25, servedAt: now() },
    ],
    'upi-ids': upiDocs,
    'upi-labels': [{ upiId: QR_A, label: 'GC' }],
    clients: clients.map((c) => ({ ...c, repl: `https://${c.clientId}.example` })),
    userData: [{ chatId: '7712345678', clientId: 'c1', profile: 'p1', username: '@buyer' }],
  });

  it('items of every row sum to the table row, from the same read; usernames and hosts joined; no image/ocr', async () => {
    const reads: any[] = [];
    const svc = mk(data(), reads);
    const table: any = await svc.upiRevenue('today');
    expect(table.rows.every((r: any) => typeof r.key === 'string')).toBe(true);
    expect(table).not.toHaveProperty('credits');
    for (const row of table.rows) {
      const res: any = await svc.upiRevenueItems('today', row.key);
      expect(res.total).toEqual({ rupees: row.rupees, credits: row.credits });
      expect(res.likely).toEqual(row.likely);
      expect(res.row).toEqual(row);
      expect(res.asOf).toBe(table.asOf);
    }
    expect(reads.filter((r) => r.coll === 'paymentProofs')).toHaveLength(1);
    const gc: any = await svc.upiRevenueItems('today', 'lGC');
    expect(gc.items.map((i: any) => i.match).sort()).toEqual(['id', 'id', 'name']);
    expect(gc.likely).toEqual({ rupees: 40, credits: 1 });
    const rl: any = await svc.upiRevenueItems('today', table.rows.find((r: any) => r.id === '****2345@fbpe').key);
    expect(rl.items[0]).toMatchObject({ chatId: '7712345678', clientId: 'c1', username: '@buyer', clientHost: 'https://c1.example', proofId: 'c1-7712345678-5', match: 'id' });
    const other: any = await svc.upiRevenueItems('today', 'other');
    expect(other.items.map((i: any) => i.rupees)).toEqual([25]);
    for (const r of reads.filter((x) => x.coll === 'paymentProofs')) expect(Object.keys(r.opts.projection).filter((k) => /image|ocr/i.test(k))).toEqual(['ocr.precheckText']);
    for (const r of reads) expect(r.opts.readPreference).toBe('secondaryPreferred');
  });

  it('a key not in the window is 404', async () => {
    const svc = mk(data());
    await expect(svc.upiRevenueItems('today', 'u000000000000')).rejects.toThrow(NotFoundException);
  });
});

describe('rollup by explicit label (upi-labels collection, owner 2026-11-23)', () => {
  // LS has three ids: two paytm QRs and a Paytm (@ptys) id. RL has one. One gpay id has no label.
  const LS_A = 'paytmqr281005050101lsaaaaum3d@paytm';
  const LS_B = 'paytmqr281005050101lsbbbb9jv0@paytm';
  const LS_PT = 'paytm.s1abcdefvr3l@ptys';
  const RL_ID = 'BHARATPE.9000012345@fbpe';
  const GP = 'someshop5-10@waaxis';
  const docs = [{ _id: 'x', paytm1: RL_ID, qrId3: LS_B, qrId5: LS_A, ppay: LS_PT, gpay: GP }];
  const cl = [
    { clientId: 'k1', qrId: LS_A, gpayId: GP },
    { clientId: 'k2', qrId: LS_B, gpayId: null },
    { clientId: 'k3', qrId: RL_ID, gpayId: null },
  ];
  const labels = [
    { upiId: LS_A, label: 'LS' },
    { upiId: LS_B.toUpperCase(), label: 'ls' },
    { upiId: RL_ID, label: 'RL' },
    { upiId: 'retired0000@ybl', label: 'RG' },
    { upiId: LS_PT, label: 'not a label!' },
  ];
  const proofs: UpiProofRow[] = [
    p({ chatId: 'a', clientId: 'k1', payeeUpiId: LS_A, payeeName: 'LAKSHMI STORES', creditAmount: 100 }),
    p({ chatId: 'a', clientId: 'k1', payeeUpiId: LS_A, payeeName: 'Lakshmi Stores', creditAmount: 50 }),
    p({ chatId: 'b', clientId: 'k2', payeeUpiId: LS_B, payeeName: 'Lakshmi Store', creditAmount: 75 }),
    p({ chatId: 'a', clientId: 'k2', payeeUpiId: LS_B, payeeName: 'Lakshmi Stores', creditAmount: 25 }),
    p({ chatId: 'c', clientId: 'k1', payeeUpiId: LS_PT, payeeName: 'Lakshmi Stores', creditAmount: 100 }),
    p({ chatId: 'd', clientId: 'k3', payeeUpiId: RL_ID, payeeName: 'Ravva Lakshmi', creditAmount: 200 }),
    p({ chatId: 'e', clientId: 'k1', payeeUpiId: GP, payeeName: 'Reddy Girl', creditAmount: 40 }),
    p({ chatId: 'f', clientId: 'k2', payeeUpiId: LS_B, payeeName: 'Ravva Laxmi', creditAmount: 60 }),
    p({ chatId: 'g', clientId: 'k1', payeeUpiId: null, payeeName: 'LAXMI STORES', creditAmount: 30 }),
    p({ chatId: 'h', payeeUpiId: 'stranger9876@ybl', payeeName: 'Priya Sharma', creditAmount: 10 }),
  ];
  const before = foldUpiRevenueWithCredits({ proofs, fakeChats: new Set(), upiDocs: docs, clients: cl });
  const after = foldUpiRevenueWithCredits({ proofs, fakeChats: new Set(), upiDocs: docs, clients: cl, labels });
  const row = (key: string) => after.fold.rows.find((r) => r.key === key)!;

  it('all ids with the same label collapse into one row; ₹, credits and distinct payers summed', () => {
    const ls = row('lLS');
    expect(ls).toMatchObject({ kind: 'label', label: 'LS', tag: 'LS', id: null, rupees: 250, credits: 4, payers: 2, qrClients: ['k1', 'k2'] });
    expect(ls.upis!.map((u) => [u.id, u.rupees, u.credits, u.label])).toEqual([['****um3d@paytm', 150, 2, 'LS'], ['****9jv0@paytm', 100, 2, 'LS']]);
    expect(after.fold.rows.filter((r) => r.label === 'LS')).toHaveLength(1);
  });

  it('a single-id label is one row with that id inside, same numbers as before', () => {
    const rl = row('lRL');
    const old = before.fold.rows.find((r) => r.id === '****2345@fbpe')!;
    expect(rl).toMatchObject({ kind: 'label', rupees: old.rupees, credits: old.credits, payers: old.payers, share: old.share });
    expect(rl.upis!.map((u) => u.id)).toEqual(['****2345@fbpe']);
  });

  it('an unlabelled id keeps its own row; no row carries a label suggestion', () => {
    const pt = after.fold.rows.find((r) => r.id === '****vr3l@ptys')!;
    expect(pt).toMatchObject({ kind: 'listed', label: null, rupees: 100, credits: 1 });
    const gp = after.fold.rows.find((r) => r.id === '****5-10@waaxis')!;
    expect(gp).toMatchObject({ label: null, rupees: 40 });
    for (const r of [...after.fold.rows, ...after.fold.rows.flatMap((x) => x.upis ?? [])]) expect(r).not.toHaveProperty('suggestedLabel');
    // A label of an id with no credit gets no row (invalid labels are ignored).
    expect(after.fold.rows.some((r) => r.key === 'lRG')).toBe(false);
  });

  it('a "Laxmi" payee is never put under a label: its credits form one flagged row', () => {
    const lx = row('laxmi');
    expect(lx).toMatchObject({ kind: 'laxmi', id: null, label: null, tag: null, rupees: 90, credits: 2, payers: 2 });
    expect(bankingTag('Ravva Laxmi')).toBeNull();
    expect(bankingTag('LAXMI STORES')).toBeNull();
    expect(bankingTag('Lakshmi Store')).toBe('LS');
    expect(bankingTag('store lakshmi')).toBe('LS');
    expect(row('lLS').rupees).toBe(250);
    expect(after.fold.rows.map((r) => r.kind).slice(-2)).toEqual(['laxmi', 'other']);
  });

  it('totals are unchanged: rows sum to the total, which equals the unlabelled fold', () => {
    expect(after.fold.total).toEqual(before.fold.total);
    expect(after.fold.total).toEqual({ rupees: 690, payers: 8, credits: 10 });
    expect(after.fold.rows.reduce((s, r) => s + r.rupees, 0)).toBe(after.fold.total.rupees);
    expect(after.fold.rows.reduce((s, r) => s + r.credits, 0)).toBe(after.fold.total.credits);
    expect(after.fold.rows.reduce((s, r) => s + r.share, 0)).toBeCloseTo(1, 3);
    expect(after.fold.idsWithCredits).toBe(5);
  });

  it('without labels the rows are per id, as before (no label rows)', () => {
    expect(before.fold.rows.some((r) => r.kind === 'label')).toBe(false);
    expect(before.fold.rows.every((r) => r.label === null)).toBe(true);
  });

  it('drill-down of a label row returns the credits of all its ids; a sub-row key returns its own', () => {
    const ls = row('lLS');
    const items = upiRowItems(after.credits, 'lLS');
    expect(items).toHaveLength(4);
    expect(items.reduce((s, i) => s + i.rupees, 0)).toBe(250);
    expect(new Set(items.map((i) => i.payeeUpi))).toEqual(new Set(['****um3d@paytm', '****9jv0@paytm']));
    for (const u of ls.upis!) {
      const sub = upiRowItems(after.credits, u.key);
      expect(sub.reduce((s, i) => s + i.rupees, 0)).toBe(u.rupees);
      expect(sub).toHaveLength(u.credits);
    }
    expect(upiRowItems(after.credits, 'laxmi').map((i) => i.rupees).sort()).toEqual([30, 60]);
    for (const r of after.fold.rows) expect(upiRowItems(after.credits, r.key).reduce((s, i) => s + i.rupees, 0)).toBe(r.rupees);
  });

  it('row keys of label and laxmi rows pass the controller check; junk does not', () => {
    expect(parseUpiRowKey('lLS')).toBe('lLS');
    expect(parseUpiRowKey('laxmi')).toBe('laxmi');
    expect(() => parseUpiRowKey('l')).toThrow(BadRequestException);
    expect(() => parseUpiRowKey('lls$')).toThrow(BadRequestException);
  });

  it('service: reads upi-labels read-only and serves label rows and their drill-down', async () => {
    const reads: any[] = [];
    const now = new Date();
    const data: Record<string, any[]> = {
      paymentProofs: proofs.map((x) => ({ ...x, servedAt: now })),
      'upi-ids': docs,
      'upi-labels': labels,
      clients: cl,
      userData: [],
    };
    const writes = jest.fn();
    const connection = { collection: (coll: string) => ({ find: (filter: any, opts: any) => { reads.push({ coll, filter, opts }); return { toArray: async () => (coll === 'userData' ? [] : data[coll] ?? []) }; }, updateOne: writes, insertOne: writes }) };
    const svc = new MonitorService(ledgerPg(data.paymentProofs) as any, connection as any, {} as any);
    svc.prewarmDelayMs = -1;
    const table: any = await svc.upiRevenue('today');
    expect(writes).not.toHaveBeenCalled();
    expect(reads.find((r) => r.coll === 'upi-labels').opts.readPreference).toBe('secondaryPreferred');
    expect(table.total.rupees).toBe(690);
    const ls: any = await svc.upiRevenueItems('today', 'lLS');
    expect(ls.total).toEqual({ rupees: 250, credits: 4 });
    expect(ls.row.upis).toHaveLength(2);
    const sub: any = await svc.upiRevenueItems('today', ls.row.upis[0].key);
    expect(sub.total).toEqual({ rupees: 150, credits: 2 });
    expect(JSON.stringify(table).toLowerCase()).not.toContain('lsaaaaum3d');
  });
});

describe('review fixes (2026-11-23)', () => {
  it('isLaxmiName matches a word starting with "laxm", never letters joined across words', () => {
    for (const n of ['Laxmi', 'Laxmi Stores', 'LAXMI', 'Ravva Laxmi', 'mrs.laxmi']) expect(isLaxmiName(n)).toBe(true);
    for (const n of ['Lakshmi', 'Lakshmi Stores', 'Vilax Mishra', 'Ravva Lakshmi', '', null]) expect(isLaxmiName(n)).toBe(false);
  });

  it('isLaxmiName also flags a name read joined ("RAVVALAXMI"): any word containing "laxm"', () => {
    for (const n of ['RAVVALAXMI', 'RavvaLaxmi', 'mrsravvalaxmi']) expect(isLaxmiName(n)).toBe(true);
    for (const n of ['Vilax Mishra', 'Lakshmi', 'RAVVALAKSHMI', 'Vilax-Mishra']) expect(isLaxmiName(n)).toBe(false);
  });

  const LS_A = 'paytmqr281005050101lsaaaaum3d@paytm';
  const docs = [{ _id: 'x', qrId: LS_A }];
  const cl = [{ clientId: 'k1', qrId: LS_A, gpayId: null }];
  const mkSvc = (labelsRead: () => Promise<any[]>) => {
    const data: Record<string, any[]> = {
      paymentProofs: [
        { chatId: 'a', clientId: 'k1', payeeUpiId: LS_A, payeeName: 'Lakshmi Stores', creditAmount: 100, servedAt: new Date() },
        { chatId: 'b', clientId: 'k1', payeeUpiId: LS_A, payeeName: 'Ravva Laxmi', creditAmount: 40, servedAt: new Date() },
      ],
      'upi-ids': docs,
      clients: cl,
      userData: [],
    };
    const connection = { collection: (coll: string) => ({ find: () => ({ toArray: () => (coll === 'upi-labels' ? labelsRead() : Promise.resolve(data[coll] ?? [])) }) }) };
    const svc = new MonitorService(ledgerPg(data.paymentProofs) as any, connection as any, {} as any);
    svc.prewarmDelayMs = -1;
    const log = jest.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
    return { svc, log, warn };
  };
  const lines = (spy: jest.SpyInstance) => spy.mock.calls.map((c) => String(c[0]));

  it('logs one greppable fold summary per fold build', async () => {
    const { svc, log } = mkSvc(async () => [{ upiId: LS_A, label: 'LS' }]);
    await svc.upiRevenue('today');
    await svc.upiRevenue('today');
    const fold = lines(log).filter((l) => l.startsWith('upi-labels kind=fold'));
    expect(fold).toEqual(['upi-labels kind=fold window=today labels=1 labelRows=1 unlabelled=0 laxmiCredits=1']);
  });

  it('a failed labels read falls back to one row per id with the same totals, logged, not a 503', async () => {
    const ok = await mkSvc(async () => []).svc.upiRevenue('today');
    const { svc, warn, log } = mkSvc(async () => { throw new Error('boom mongodb+srv://cluster9.example.net/tgclients'); });
    const res: any = await svc.upiRevenue('today');
    expect(res.total).toEqual((ok as any).total);
    expect(res.rows.some((r: any) => r.kind === 'label')).toBe(false);
    const failed = lines(warn).filter((l) => l.startsWith('upi-labels kind=read_failed'));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain('err=boom');
    expect(failed[0]).not.toContain('cluster9.example.net');
    expect(failed[0]).toContain('<uri>');
    expect(lines(log).some((l) => l.startsWith('upi-labels kind=fold window=today labels=0 '))).toBe(true);
    expect(res.notes).toContain('Labels unavailable, showing one row per UPI id.');
    expect((ok as any).notes).not.toContain('Labels unavailable, showing one row per UPI id.');
  });
});

describe('owner 2026-12-20: the UPI table and the revenue cards read one source', () => {
  // One window of credits: a clean multi-credit chat, a web chat, a chat marked fake in Postgres only (Mongo has no
  // mark), a ₹1,000 credit, a voided row whose proof shows no Uncredit, and a credit whose proof is gone.
  const fixture = () => {
    const now = Date.now();
    const at = (minAgo: number) => new Date(Math.max(istDayStart(istDate(now)), now - minAgo * 60_000));
    const proofs: any[] = [
      { chatId: '7712345678', clientId: 'c1', payeeUpiId: RL, payeeName: 'Mrs RAVVA LAKSHMI', creditAmount: 100, servedAt: at(5) },
      { chatId: '7712345678', clientId: 'c1', payeeUpiId: RL, payeeName: 'Mrs RAVVA LAKSHMI', creditAmount: 250, servedAt: at(4) },
      { chatId: 'web_u_1234', clientId: 'c3', payeeUpiId: QR_A, payeeName: 'Girls Community', creditAmount: 50, servedAt: at(3) },
      { chatId: '7700000099', clientId: 'c2', payeeUpiId: RL, payeeName: 'Mrs RAVVA LAKSHMI', creditAmount: 70, servedAt: at(3) },
      { chatId: '7700000100', clientId: 'c2', payeeUpiId: RL, payeeName: 'Mrs RAVVA LAKSHMI', creditAmount: 1000, servedAt: at(2) },
      { chatId: '7700000101', clientId: 'c2', payeeUpiId: RL, payeeName: 'Mrs RAVVA LAKSHMI', creditAmount: 40, servedAt: at(2) },
    ];
    const pg = ledgerPg(proofs, { fake: ['7700000099'] });
    pg.rows[5].voided = true; // voided in Postgres (payment_void); the proof carries no journal
    pg.rows.push({ client_id: 'c1', ts: at(1), chat_id: '7700000200', amount: 30, proof_id: 'c1-7700000200-9', owner_amount: 30, cheat_flagged: false, voided: false });
    return { now, proofs, pg };
  };
  const svcOf = (proofs: any[], pg: any, reads: any[] = []) => {
    const data: Record<string, any[]> = { paymentProofs: proofs, 'upi-ids': upiDocs, clients };
    const connection = { collection: (coll: string) => ({ find: (filter: any, opts: any) => { reads.push({ coll, filter, opts }); return { toArray: async () => (filter?.$or ? [] : data[coll] ?? []) }; } }) };
    const svc = new MonitorService(pg, connection as any, {} as any);
    svc.prewarmDelayMs = -1;
    return svc;
  };
  // The cards: monitor-merge toCredit + revenueBy over the payment_event_owner rows (the view drops voided rows).
  const cardOf = (pg: any, start: number, end: number) => revenueBy(pg.rows.filter((r: any) => !r.voided).map(toCredit), start, end).total;

  it('table total ₹ and payers equal the card total for the same rows (today and 7d)', async () => {
    const { now, proofs, pg } = fixture();
    const svc = svcOf(proofs, pg);
    const today: any = await svc.upiRevenue('today');
    const card = cardOf(pg, istDayStart(istDate(now)), now + 1);
    expect(card).toMatchObject({ revenue: 430, payers: 3 });
    expect({ rupees: today.total.rupees, payers: today.total.payers }).toEqual({ rupees: card.revenue, payers: card.payers });
    const week: any = await svc.upiRevenue('7d');
    const card7 = cardOf(pg, istDayStart(addDays(istDate(now), -6)), now + 1);
    expect({ rupees: week.total.rupees, payers: week.total.payers }).toEqual({ rupees: card7.revenue, payers: card7.payers });
    // the rows still add up to the total
    expect(today.rows.reduce((t: number, r: any) => t + r.rupees, 0)).toBe(today.total.rupees);
  });

  it('fake = cheat_flagged, voided rows out and counted, ₹1,000 out; a row whose proof is gone lands on Other (noProof)', async () => {
    const { proofs, pg } = fixture();
    const reads: any[] = [];
    const res: any = await svcOf(proofs, pg, reads).upiRevenue('today');
    expect(res.excluded).toMatchObject({ fakeRupees: 70, fakeCredits: 1, bigRupees: 1000, bigCredits: 1, voidedCredits: 1 });
    expect(res.noProof).toEqual({ rupees: 30, credits: 1 });
    expect(res.rows.find((r: any) => r.kind === 'other')).toMatchObject({ rupees: 30, credits: 1 });
    // the missing proof was looked up by its key (chatId + telegramMsgId), read-only
    const byId = reads.find((r) => r.coll === 'paymentProofs' && r.filter.$or);
    expect(byId.filter.$or).toEqual([{ chatId: '7700000200', telegramMsgId: 9 }]);
    expect(byId.opts.readPreference).toBe('secondaryPreferred');
  });

  it('a web credit counts under its payee id like a Telegram one', async () => {
    const { proofs, pg } = fixture();
    const res: any = await svcOf(proofs, pg).upiRevenue('today');
    expect(res.rows.find((r: any) => r.id === '****gh9q@paytm')).toMatchObject({ rupees: 50, credits: 1, payers: 1 });
  });
});

describe('owner 2026-12-28: confirmed (id, text) and likely (qr) money', () => {
  // Made-up ids: two labelled LS QRs, one labelled GC QR, one individual's own id (no label), one id named only by config.
  const LSA = 'paytmqr9990001lsaaaa1111@paytm';
  const LSB = 'paytmqr9990002lsbbbb2222@ptys';
  const GCX = 'paytmqr9990003gcxxxx3333@paytm';
  const CFG = 'fakecfg4444@yesbank';
  const OWN = 'someperson5555@jio';
  const docs = [{ qrId: LSA, qrId1: LSB, qrId2: GCX, paytm1: CFG, gpay: OWN }];
  const cl = [
    { clientId: 'swap', qrId: LSB, gpayId: OWN }, // on LSA until day 4, LSB now
    { clientId: 'quiet', qrId: LSA, gpayId: null },
    { clientId: 'gp', qrId: GCX, gpayId: LSB },
    { clientId: 'own', qrId: OWN, gpayId: null },
  ];
  const D = 86_400_000;
  const at = (day: number, hour = 0) => new Date(Date.UTC(2026, 11, 10, 6) + day * D + hour * 3_600_000);
  let n = 0;
  const rc = (clientId: string, id: string | null, name: string | null, day: number, hour = 0, chatId = `r${n++}`) =>
    p({ chatId, clientId, payeeUpiId: id, payeeName: name, creditAmount: 10, servedAt: at(day, hour), proofId: `pr${n++}` });
  const names = [
    ...[0, 1, 2, 3].map((h) => rc('hist', LSA, 'Lakshmi Stores', 0, h)),
    ...[0, 1, 2].map((h) => rc('hist', LSB, 'LAKSHMI STORES', 0, h)),
    ...[0, 1, 2].map((h) => rc('hist', GCX, 'Girls Community', 0, h)),
    ...[0, 1, 2].map((h) => rc('hist', OWN, 'Shetty Saikumar', 0, h)),
  ];
  const swapReads = [...[0, 1, 2].map((h) => rc('swap', LSA, 'Lakshmi Stores', 1, h)), ...[0, 1, 2].map((h) => rc('swap', LSB, 'Lakshmi Stores', 4, h))];
  const credit = (chatId: string, clientId: string, name: string | null, day: number, hour: number, amount: number, id: string | null = null, text?: string) =>
    p({ chatId, clientId, payeeUpiId: id, payeeName: name, creditAmount: amount, servedAt: at(day, hour), proofId: `c-${chatId}`, ...(text ? { ocr: { precheckText: text } } : {}) });
  const credits = [
    credit('sw1', 'swap', 'Lakshmi Stores', 1, 3, 101), // swap client, before its move: LSA (likely)
    credit('sw4', 'swap', 'Lakshmi Stores', 4, 3, 102), // after its move: LSB (likely)
    credit('q1', 'quiet', 'Lakshmi Stores', 5, 5, 103), // no own receipts near: current qrId LSA (likely)
    credit('g1', 'gp', 'Lakshmi Stores', 6, 0, 104), // qrId is GC, carries no LS; gpay rule is gone: not placed
    credit('own1', 'own', 'Shetty Saikumar', 5, 0, 105), // client QR is an individual's id with no label: never guessed
    credit('ss', 'none', 'Shetty Sai Kumar', 5, 0, 106, null), // configured rule is gone: not placed
    credit('idwins', 'quiet', 'Lakshmi Stores', 9, 0, 107, LSB, `Paid to\nLakshmi Stores\n${GCX}`), // id read beats the text
    credit('txt', 'gp', 'Lakshmi Stores', 8, 1, 108, null, 'Paid to\nLAKSHMI STORES\nUPI ID: paytmqr•••••lsbbbb2222@ptys'), // masked id in text
    credit('frgtxt', 'gp', null, 8, 2, 109, 'stranger1234@ybl', `To: ${LSA.toUpperCase()}\nFrom: stranger1234@ybl`), // foreign read, ours in text
    credit('frg', 'quiet', 'Lakshmi Stores', 5, 0, 110, 'stranger1234@ybl'), // foreign id read, a name of ours: stays other, no guess
    credit('lx', 'quiet', 'Ravva Laxmi', 5, 0, 111), // Laxmi: the laxmi row
  ];
  const labels = [{ upiId: LSA, label: 'LS' }, { upiId: LSB, label: 'LS' }, { upiId: GCX, label: 'GC' }, { upiId: CFG, label: 'BPLS', names: ['SS'] }];
  const input = { proofs: credits, accountProofs: [...names, ...swapReads, ...credits], fakeChats: new Set<string>(), upiDocs: docs, clients: cl, labels };
  const { fold, credits: counted } = foldUpiRevenueWithCredits(input);
  const of = (chat: string) => counted.find((c) => c.proof.chatId === chat)!;
  const keyOf = (id: string) => upiRowKey(id.toLowerCase());
  const allRows = () => [...fold.rows, ...fold.rows.flatMap((r) => r.upis ?? [])];

  it('rule id: the id read wins over the text and every guess', () => {
    expect(of('idwins')).toMatchObject({ key: keyOf(LSB), match: 'id', rule: 'id' });
  });

  it('rule text: our id printed masked in the receipt text is confirmed; a foreign id read with ours in the text goes to ours', () => {
    expect(of('txt')).toMatchObject({ key: keyOf(LSB), row: 'lLS', match: 'id', rule: 'text', idOurs: false });
    expect(of('frgtxt')).toMatchObject({ key: keyOf(LSA), rule: 'text' });
  });

  it("rule qr (likely): a client that moved ids mid-window gets the id its own receipts showed then; else today's qrId", () => {
    expect(of('sw1')).toMatchObject({ key: keyOf(LSA), match: 'name', rule: 'qr' });
    expect(of('sw4')).toMatchObject({ key: keyOf(LSB), match: 'name', rule: 'qr' });
    expect(of('q1')).toMatchObject({ key: keyOf(LSA), rule: 'qr' });
  });

  it("an individual's id with no label is never guessed, even as the client QR carrying the name read", () => {
    expect(of('own1')).toMatchObject({ key: 'noupi', rule: null });
    expect(allRows().find((r) => r.key === keyOf(OWN))).toMatchObject({ rupees: 0, likely: { rupees: 0, credits: 0 } });
  });

  it('gpay, chat and configured rules are gone; a foreign id read stays other even when a guess would fit', () => {
    expect(of('g1')).toMatchObject({ key: 'noupi', rule: null });
    expect(of('ss')).toMatchObject({ key: 'noupi', rule: null });
    expect(of('frg')).toMatchObject({ key: 'other', match: 'none', rule: null });
    expect(UPI_RULES).toEqual(['id', 'text', 'qr']);
  });

  it('rows: rupees = confirmed, likely apart, on label rows, their upis and the response; sorted by confirmed + likely', () => {
    const ls = fold.rows.find((r) => r.key === 'lLS')!;
    expect(ls).toMatchObject({ rupees: 107 + 108 + 109, credits: 3, likely: { rupees: 101 + 102 + 103, credits: 3 } });
    expect(ls.upis!.find((u) => u.key === keyOf(LSA))).toMatchObject({ rupees: 109, credits: 1, likely: { rupees: 101 + 103, credits: 2 }, byRule: { text: { rupees: 109, credits: 1 }, qr: { rupees: 204, credits: 2 } } });
    expect(ls.upis!.find((u) => u.key === keyOf(LSB))).toMatchObject({ rupees: 107 + 108, likely: { rupees: 102, credits: 1 } });
    for (const r of allRows()) expect(r.likely).toEqual({ rupees: expect.any(Number), credits: expect.any(Number) });
    expect(fold.likely).toEqual({ rupees: 306, credits: 3 });
    expect(fold.rows[0].key).toBe('lLS');
  });

  it('sums add up: every credit counted once; row rupees + row likely = total; byRule = placed credits', () => {
    const sum = credits.reduce((s, c) => s + Number(c.creditAmount), 0);
    expect(fold.total).toEqual({ rupees: sum, payers: credits.length, credits: credits.length });
    expect(fold.rows.reduce((s, r) => s + r.rupees, 0) + fold.likely.rupees).toBe(sum);
    expect(fold.rows.reduce((s, r) => s + r.credits + r.likely.credits, 0)).toBe(credits.length);
    expect(fold.rows.reduce((s, r) => s + r.share, 0)).toBeCloseTo(1, 3);
    expect(foldUpiRevenue({ ...input, labels: [] }).total).toEqual(fold.total);
    expect(fold.byRule).toMatchObject({ id: { credits: 1 }, text: { credits: 2 }, qr: { credits: 3 } });
    expect(fold.rows.find((r) => r.key === 'noupi')).toMatchObject({ rupees: 104 + 105 + 106, credits: 3, likely: { rupees: 0, credits: 0 } });
    expect(fold.rows.slice(-3).map((r) => r.key)).toEqual(['laxmi', 'other', 'noupi']);
  });

  it('a row with only likely money still appears', () => {
    const only = foldUpiRevenue({ ...input, proofs: [credits[0]] });
    expect(only.rows.find((r) => r.key === 'lLS')).toMatchObject({ rupees: 0, credits: 0, likely: { rupees: 101, credits: 1 } });
  });

  it('drill-down items agree with their row: confirmed, likely, payers and every rule; items carry no receipt text', () => {
    for (const row of allRows()) {
      const items = upiRowItems(counted, row.key);
      expect(items.filter((i) => i.rule !== 'qr').reduce((s, i) => s + i.rupees, 0)).toBe(row.rupees);
      expect(items.filter((i) => i.rule === 'qr').reduce((s, i) => s + i.rupees, 0)).toBe(row.likely.rupees);
      expect(new Set(items.map((i) => i.chatId)).size).toBe(row.payers);
      for (const k of UPI_RULES) {
        const mine = items.filter((i) => i.rule === k);
        expect([k, mine.reduce((s, i) => s + i.rupees, 0), mine.length]).toEqual([k, row.byRule![k].rupees, row.byRule![k].credits]);
      }
      const text = JSON.stringify(items).toLowerCase();
      for (const secret of ['paid to', 'lsbbbb2222', 'stranger1234', 'from:']) expect(text).not.toContain(secret);
    }
    expect(JSON.stringify(fold).toLowerCase()).not.toContain('paid to');
  });
});

describe('rule text: our id in the receipt text', () => {
  // Two yesbank ids share the last 4 "1956" with different handles; two airtel ids share "ores".
  const YES = 'yesmerchant0001956@yesbankltd';
  const ICI = 'icimerchant0001956@icici';
  const PT = 'paytmqr2810050501011abcdefum3d@paytm';
  const ids = knownUpiIds([{ a: YES, b: ICI, c: PT, d: 'lakshmistores@airtel', e: 'stores@airtel', f: 'BHARATPE.8000073302@fbpe' }], []);

  it('full, masked, cut, split over two lines and misread ids are found', () => {
    expect(textMatchedId('Paid to\nBHARATPE.8000073302@fbpe\n₹150', ids)).toBe('bharatpe.8000073302@fbpe');
    expect(textMatchedId('To Lakshmi Stores\n...•1956@yesbankltd', ids)).toBe(YES);
    expect(textMatchedId('UPI ID: ****1956@yesbankltd', ids)).toBe(YES);
    expect(textMatchedId('To: 8000073302@fbpe', ids)).toBe('bharatpe.8000073302@fbpe');
    expect(textMatchedId('UPI ID: paytmqr28100505010\n11abcdefum3d@paytm', ids)).toBe(PT);
    expect(textMatchedId('UPI ID: paytmqr2810050501011abcdefum3o@paytm', ids)).toBe(PT); // OCR "o" for "d"
    expect(textMatchedId('Paid to\n0001956@yesban', ids)).toBe(YES); // handle cut
  });

  it('two of our ids fitting, or two found, is no match', () => {
    expect(textMatchedId('To: ****ores@airtel', ids)).toBeNull();
    expect(textMatchedId('To: ****1956@yesbankltd\nRef: icimerchant0001956@icici', ids)).toBeNull();
  });

  it('payer-side ids, bank digits without an @handle and handles not ours never count', () => {
    expect(textMatchedId('Debited from\nA/c XXXX1956\nFrom: ****1956@yesbankltd', ids)).toBeNull();
    expect(textMatchedId('Paid to Lakshmi Stores\nA/c No. XXXXXX1956\nUTR 123456781956', ids)).toBeNull();
    expect(textMatchedId('To: ****1956@ybl', ids)).toBeNull();
    expect(textMatchedId(null, ids)).toBeNull();
  });

  it('rule id: a cut payee id read fits by @handle + last 4 when the end alone fits two ids', () => {
    expect(matchUpi('…1956@yesbankltd', ids)).toBe(YES);
    expect(matchUpi('1956@icici', ids)).toBe(ICI);
    expect(matchUpi('rahul1956@yesbankltd', ids)).toBeNull(); // a different id that ends the same is not ours
    expect(confirmedIdOf(p({ payeeUpiId: null, ocr: { precheckText: 'To ****1956@yesbankltd' } }), ids)).toEqual({ id: YES, rule: 'text' });
  });

  it('service: the arpitha1-like credit with our cut id only in the text lands on its label by rule text; text never returned', async () => {
    const now = new Date();
    const text = 'Paid to\nLakshmi Stores\n..•1956@yesbankltd\nRef 99887766';
    const data: Record<string, any[]> = {
      paymentProofs: [{ chatId: '7712340001', clientId: 'arp', payeeUpiId: null, payeeName: 'Lakshmi Stores', creditAmount: 150, servedAt: now, proofId: 'arp-7712340001-1', telegramMsgId: 1, ocr: { precheckText: text } }],
      'upi-ids': [{ a: YES, b: ICI }],
      'upi-labels': [{ upiId: YES, label: 'BPLS' }],
      clients: [{ clientId: 'arp', qrId: ICI, gpayId: null }],
      userData: [],
    };
    const connection = { collection: (coll: string) => ({ find: () => ({ toArray: async () => data[coll] ?? [] }) }) };
    const svc = new MonitorService(ledgerPg(data.paymentProofs) as any, connection as any, {} as any);
    svc.prewarmDelayMs = -1;
    const log = jest.spyOn((svc as any).logger, 'log').mockImplementation(() => undefined);
    const res: any = await svc.upiRevenue('today');
    expect(res.rows.find((r: any) => r.key === 'lBPLS')).toMatchObject({ rupees: 150, credits: 1, likely: { rupees: 0, credits: 0 }, byRule: { text: { rupees: 150, credits: 1 } } });
    expect(res.likely).toEqual({ rupees: 0, credits: 0 });
    const items: any = await svc.upiRevenueItems('today', 'lBPLS');
    expect(items.items.map((i: any) => [i.rule, i.match, i.rupees])).toEqual([['text', 'id', 150]]);
    // The masked id found in the text is shown, not "no id read".
    expect(items.items[0].payeeUpi).toBe('****1956@yesbankltd');
    expect(items.total).toEqual({ rupees: 150, credits: 1 });
    for (const out of [JSON.stringify(res), JSON.stringify(items), JSON.stringify(log.mock.calls)]) {
      expect(out).not.toContain('99887766');
      expect(out.toLowerCase()).not.toContain('paid to');
    }
  });
});

describe('owner 2026-12-28: names of an id', () => {
  const A = 'madeupaaaa1111@paytm';
  const B = 'madeupbbbb2222@paytm';
  const known = knownUpiIds([{ a: A, b: B }], []);
  const reads = (id: string, name: string, k: number) => Array.from({ length: k }, () => p({ payeeUpiId: id, payeeName: name }));

  it('one misread name in five keeps the majority name (80%); three in four does not', () => {
    const names = idNamesOf(seenReceipts([...reads(A, 'Lakshmi Stores', 4), ...reads(A, 'Girls Community', 1), ...reads(B, 'Lakshmi Stores', 3), ...reads(B, 'Reddy Girl', 1)], known), new Map());
    expect([...names.get(A.toLowerCase())!]).toEqual(['LS']);
    expect(names.has(B.toLowerCase())).toBe(false);
    expect(idNamesOf(seenReceipts(reads(A, 'Lakshmi Stores', 1), known), new Map()).has(A.toLowerCase())).toBe(false); // 1 read
  });

  it('a misread name no longer drops the client QR: the credit goes to it, not to the other LS id', () => {
    const cl = [{ clientId: 'k', qrId: A, gpayId: null }];
    const history = [...reads(A, 'Lakshmi Stores', 4), ...reads(A, 'Girls Community', 1), ...reads(B, 'Lakshmi Stores', 2)].map((x) => ({ ...x, clientId: 'other' }));
    const credit = p({ chatId: 'm', clientId: 'k', payeeUpiId: null, payeeName: 'Lakshmi Stores', creditAmount: 60 });
    const labels = [{ upiId: A, label: 'LA' }, { upiId: B, label: 'LB' }];
    const { credits } = foldUpiRevenueWithCredits({ proofs: [credit], accountProofs: [...history, credit], fakeChats: new Set(), upiDocs: [{ a: A, b: B }], clients: cl, labels });
    expect(credits[0]).toMatchObject({ key: upiRowKey(A.toLowerCase()), rule: 'qr', match: 'name' });
  });

  it('configured names come first and replace the learned name; invalid tags are dropped', () => {
    const configured = namesOfIds([{ upiId: A.toUpperCase(), names: ['ls', 'SS', 'bad tag', 3] }, { upiId: B, label: 'X' }, { upiId: 'noat', names: ['LS'] }]);
    expect([...configured.entries()].map(([k, v]) => [k, [...v].sort()])).toEqual([[A.toLowerCase(), ['LS', 'SS']]]);
    const names = idNamesOf(seenReceipts(reads(A, 'Girls Community', 5), known), configured);
    expect([...names.get(A.toLowerCase())!].sort()).toEqual(['LS', 'SS']);
  });

  it('service: reads upi-labels names and guesses the labelled client QR that carries the configured name', async () => {
    const now = new Date();
    const data: Record<string, any[]> = {
      paymentProofs: [{ chatId: 'z1', clientId: 'k', payeeUpiId: null, payeeName: 'SHETTY SAI KUMAR', creditAmount: 80, servedAt: now }],
      'upi-ids': [{ a: A }],
      'upi-labels': [{ upiId: A, label: 'BP', names: ['SS'] }],
      clients: [{ clientId: 'k', qrId: A, gpayId: null }],
      userData: [],
    };
    const reads2: any[] = [];
    const connection = { collection: (coll: string) => ({ find: (filter: any, opts: any) => { reads2.push({ coll, opts }); return { toArray: async () => data[coll] ?? [] }; } }) };
    const svc = new MonitorService(ledgerPg(data.paymentProofs) as any, connection as any, {} as any);
    svc.prewarmDelayMs = -1;
    const res: any = await svc.upiRevenue('today');
    expect(reads2.find((r) => r.coll === 'upi-labels').opts.projection).toMatchObject({ upiId: 1, label: 1, names: 1, since: 1 });
    expect(res.rows.find((r: any) => r.key === 'lBP')).toMatchObject({ rupees: 0, likely: { rupees: 80, credits: 1 }, nameRupees: 80, byRule: { qr: { rupees: 80, credits: 1 } } });
    expect(res.byRule.qr).toEqual({ rupees: 80, credits: 1 });
    const items: any = await svc.upiRevenueItems('today', 'lBP');
    expect(items.items.map((i: any) => [i.match, i.rule])).toEqual([['name', 'qr']]);
    expect(items.likely).toEqual({ rupees: 80, credits: 1 });
  });
});

describe('upi-labels since: an id takes no guessed credit before it came into use', () => {
  const OLD = 'oldls1111@paytm';
  const NEW = 'newls2222@yesbank';
  const start = new Date('2026-12-20T04:00:00Z');
  const hour = (h: number) => new Date(start.getTime() + h * 3_600_000);
  const run = (credit: Partial<UpiProofRow>, since: unknown = start) => {
    const seen = [1, 2, 3, 4].map((h) => p({ chatId: `o${h}`, clientId: 'k', payeeUpiId: OLD, payeeName: 'Lakshmi Stores', servedAt: hour(-h) }));
    const c = p({ chatId: 'x', payeeUpiId: null, creditAmount: 50, ...credit });
    return foldUpiRevenueWithCredits({
      proofs: [c], accountProofs: [...seen, c], fakeChats: new Set(), upiDocs: [{ a: OLD, b: NEW }],
      clients: [{ clientId: 'k', qrId: NEW, gpayId: null }, { clientId: 'far', qrId: NEW, gpayId: null }],
      labels: [{ upiId: NEW, label: 'NEW', names: ['LS', 'SS'], since }, { upiId: OLD, label: 'OLD' }],
    }).credits[0];
  };

  it('a credit before the start never goes to the new id by current QR', () => {
    expect(run({ clientId: 'far', payeeName: 'Lakshmi Stores', servedAt: hour(-30) })).toMatchObject({ key: 'noupi', rule: null });
    expect(run({ clientId: 'far', payeeName: 'Lakshmi Stores', servedAt: hour(30) })).toMatchObject({ key: upiRowKey(NEW), rule: 'qr' });
  });

  it('right after a swap between two ids with the same name the new QR wins over the old receipts of that day', () => {
    expect(run({ clientId: 'k', payeeName: 'Lakshmi Stores', servedAt: hour(1) })).toMatchObject({ key: upiRowKey(NEW), rule: 'qr' });
    expect(run({ clientId: 'k', payeeName: 'Lakshmi Stores', servedAt: hour(-0.5) })).toMatchObject({ key: upiRowKey(OLD), rule: 'qr' });
  });

  it('an id read on the receipt and rows with no valid start are not limited', () => {
    expect(run({ clientId: 'k', payeeUpiId: NEW, payeeName: 'Lakshmi Stores', servedAt: hour(-1) })).toMatchObject({ rule: 'id' });
    expect(run({ clientId: 'far', payeeName: 'Lakshmi Stores', servedAt: hour(-30) }, 'yesterday')).toMatchObject({ key: upiRowKey(NEW), rule: 'qr' });
  });
});
