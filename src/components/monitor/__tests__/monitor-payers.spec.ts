/**
 * New vs repeat payers (monitor-payers.ts). Pure functions on toCredit rows; the clock is a parameter (today / asOf),
 * pinned here, never Date.now().
 */
import { toCredit, PayRow } from '../monitor-merge';
import { firstDays, payersBlock, payersReportLine, sliceOf } from '../monitor-payers';
import { paidBeforeSql, paymentRowsSql } from '../monitor-sql';

const TODAY = '2026-12-24';
/** IST wall time on an IST date -> credit row (synthetic chat ids, never real). */
const row = (date: string, hhmm: string, chat: string, amount: number, o: Partial<PayRow> = {}): PayRow => ({
  client_id: 'c1',
  ts: new Date(`${date}T${hhmm}:00.000+05:30`),
  chat_id: chat,
  amount,
  owner_amount: o.cheat_flagged ? 0 : amount,
  cheat_flagged: false,
  web: false,
  ...o,
});
const credits = (rows: PayRow[]) => rows.map(toCredit);
const asOfToday = (hhmm: string) => Date.parse(`${TODAY}T${hhmm}:00.000+05:30`);

describe('monitor-payers: new vs repeat payers', () => {
  it('flagged chat: counted in gross and flagged, never a payer, new or repeat', () => {
    const c = credits([
      row('2026-12-22', '10:00', 'A', 100),
      row('2026-12-22', '11:00', 'F', 300, { cheat_flagged: true }),
    ]);
    const s = sliceOf(c, firstDays(c, []), '2026-12-22');
    expect(s).toEqual(expect.objectContaining({ owner: 100, gross: 400, flagged: 300, payments: 1, payers: 1, new: 1, repeat: 0 }));
  });

  it('voided rows never arrive: both reads use payment_event_owner (the view drops voided_at rows)', () => {
    expect(paymentRowsSql('pay_hist', 0, 1).sql).toMatch(/FROM payment_event_owner o\s+JOIN payment_event p ON p\.id = o\.id/);
    expect(paymentRowsSql('pay_hist', 0, 1).sql).toMatch(/\(p\.mobile = 'web'\) AS web/);
    const b = paidBeforeSql(Date.parse('2026-10-25T18:30:00Z'));
    expect(b.sql).toMatch(/FROM payment_event_owner/);
    expect(b.sql).toMatch(/amount < 1000 AND NOT cheat_flagged/);
    expect(b.params).toEqual(['2026-10-25T18:30:00.000Z']);
  });

  it('same chat on two clients: one payer per day, new once ever, repeat on a later day', () => {
    const c = credits([
      row('2026-12-20', '10:00', 'A', 50, { client_id: 'c1' }),
      row('2026-12-20', '12:00', 'A', 100, { client_id: 'c2' }),
      row('2026-12-21', '09:00', 'A', 100, { client_id: 'c2' }),
    ]);
    const b = payersBlock({ credits: c, before: [], range: { from: '2026-12-20', to: '2026-12-21' }, today: TODAY, asOf: asOfToday('12:00'), client: null });
    expect(b.days.map((d) => [d.date, d.all.payers, d.all.new, d.all.repeat, d.all.payments, d.all.multi, d.all.extraPayments])).toEqual([
      ['2026-12-20', 1, 1, 0, 2, 1, 1],
      ['2026-12-21', 1, 0, 1, 1, 0, 0],
    ]);
    // range totals: new = first ever inside the range; repeat = paid before the range
    expect([b.totals.payers, b.totals.new, b.totals.repeat]).toEqual([1, 1, 0]);
    // client filter: c2's payers, first day stays person-level (A first paid on c1 the same day -> new on c2 that day)
    const c2 = payersBlock({ credits: c, before: [], range: { from: '2026-12-21', to: '2026-12-21' }, today: TODAY, asOf: asOfToday('12:00'), client: 'c2' });
    expect([c2.totals.payers, c2.totals.new, c2.totals.repeat]).toEqual([1, 0, 1]);
    expect(b.clients.map((x) => [x.clientId, x.payers, x.new, x.repeat])).toEqual([['c2', 1, 1, 0], ['c1', 1, 1, 0]]);
  });

  it('a chat that paid before the loaded window is a repeat payer', () => {
    const c = credits([row('2026-12-22', '10:00', 'OLD', 50), row('2026-12-22', '10:05', 'NEW', 50)]);
    const s = sliceOf(c, firstDays(c, ['OLD']), '2026-12-22');
    expect([s.payers, s.new, s.repeat, s.newRevenue, s.repeatRevenue]).toEqual([2, 1, 1, 50, 50]);
  });

  it('web split: tg + web = all, web from payment_event.mobile', () => {
    const c = credits([row('2026-12-22', '10:00', 'T1', 100), row('2026-12-22', '10:01', 'W'.repeat(40), 50, { web: true })]);
    const [d] = payersBlock({ credits: c, before: [], range: { from: '2026-12-22', to: '2026-12-22' }, today: TODAY, asOf: asOfToday('12:00'), client: null }).days;
    expect([d.all.payers, d.tg.payers, d.web.payers]).toEqual([2, 1, 1]);
    expect([d.all.owner, d.tg.owner, d.web.owner]).toEqual([150, 100, 50]);
  });

  it('IST day boundary: 18:29:59Z is the earlier IST day, 18:30:00Z the next', () => {
    const c = [
      toCredit({ client_id: 'c1', ts: '2026-12-21T18:29:59.000Z', chat_id: 'A', amount: 50, owner_amount: 50, cheat_flagged: false }),
      toCredit({ client_id: 'c1', ts: '2026-12-21T18:30:00.000Z', chat_id: 'B', amount: 70, owner_amount: 70, cheat_flagged: false }),
    ];
    const b = payersBlock({ credits: c, before: [], range: { from: '2026-12-21', to: '2026-12-22' }, today: TODAY, asOf: asOfToday('12:00'), client: null });
    expect(b.days.map((d) => [d.date, d.all.owner, d.all.payers])).toEqual([['2026-12-21', 50, 1], ['2026-12-22', 70, 1]]);
  });

  it('cohort return rates: null until d + k <= yesterday', () => {
    const c = credits([
      row('2026-12-20', '10:00', 'A', 50),
      row('2026-12-20', '10:00', 'B', 50),
      row('2026-12-21', '10:00', 'A', 50),
      row('2026-12-23', '10:00', 'B', 50),
    ]);
    const b = payersBlock({ credits: c, before: [], range: { from: '2026-12-20', to: '2026-12-21' }, today: TODAY, asOf: asOfToday('12:00'), client: null });
    const d20 = b.cohorts.find((x) => x.date === '2026-12-20')!;
    expect(d20.newN).toBe(2);
    expect(d20.new).toEqual({ r1: 0.5, r3: 1, r7: null, r14: null }); // 12-23 = yesterday is the last closed day
    expect(d20.all).toEqual({ r1: 0.5, r3: 1, r7: null });
    const d21 = b.cohorts.find((x) => x.date === '2026-12-21')!;
    expect([d21.newN, d21.allN, d21.all.r1, d21.all.r3]).toEqual([0, 1, 0, null]);
    expect(d21.new.r1).toBeNull(); // empty cohort
  });

  it('latestReturns: newest closed cohort days per window, pooled, with the days named (U6-1)', () => {
    const c = credits([
      row('2026-12-05', '10:00', 'D', 50), // earliest loaded day
      row('2026-12-10', '10:00', 'A', 50),
      row('2026-12-10', '11:00', 'B', 50),
      row('2026-12-15', '10:00', 'A', 50), // A back within 7 days of 12-10
      row('2026-12-16', '10:00', 'C', 50),
      row('2026-12-19', '10:00', 'D', 50), // D back within 14 days of 12-05
      row('2026-12-24', '10:00', 'C', 50), // today: never counted
    ]);
    const args = { credits: c, before: [], today: TODAY, asOf: asOfToday('12:00'), client: null };
    // Last 7 days ending yesterday: r7 of every range day is still open
    const b = payersBlock({ ...args, range: { from: '2026-12-17', to: '2026-12-23' } });
    expect(b.cohorts.every((x) => x.new.r7 === null)).toBe(true);
    const r7 = b.latestReturns.r7!;
    expect([r7.from, r7.to, r7.newN, r7.allN]).toEqual(['2026-12-10', '2026-12-16', 3, 4]);
    expect(r7.new).toBeCloseTo(1 / 3, 4); // A of A, B, C
    expect(r7.all).toBe(0.25); // A@12-10 of 4 payer-days
    expect([b.latestReturns.r1!.from, b.latestReturns.r1!.to]).toEqual(['2026-12-16', '2026-12-22']);
    expect([b.latestReturns.r3!.from, b.latestReturns.r3!.to]).toEqual(['2026-12-14', '2026-12-20']);
    // r14: 12-03..12-09 clamped to the first loaded day; all payers have no 14-day window
    expect(b.latestReturns.r14).toEqual({ from: '2026-12-05', to: '2026-12-09', newN: 1, new: 1, allN: 1, all: null });
    // a range ending today, or one day long, gives the same newest closed windows (at least 7 days)
    const today = payersBlock({ ...args, range: { from: TODAY, to: TODAY } });
    expect(today.latestReturns.r7).toEqual(r7);
    // an older range: windows end at the range end
    const old = payersBlock({ ...args, range: { from: '2026-12-10', to: '2026-12-12' } });
    expect([old.latestReturns.r7!.from, old.latestReturns.r7!.to]).toEqual(['2026-12-06', '2026-12-12']);
    // no closed day since the first loaded day: null
    const late = payersBlock({ ...args, credits: c.filter((x) => x.ms >= Date.parse('2026-12-16T00:00:00+05:30')), range: { from: '2026-12-17', to: '2026-12-23' } });
    expect(late.latestReturns.r7).toEqual({ from: '2026-12-16', to: '2026-12-16', newN: 1, new: 0, allN: 1, all: 0 });
    expect(late.latestReturns.r14).toBeNull();
  });

  it('today is partial and has no cohort; closed ranges carry no same-time cut', () => {
    const c = credits([row(TODAY, '08:00', 'A', 50)]);
    const open = payersBlock({ credits: c, before: [], range: { from: '2026-12-23', to: TODAY }, today: TODAY, asOf: asOfToday('12:00'), client: null });
    expect(open.days.map((d) => [d.date, d.partial])).toEqual([['2026-12-23', false], [TODAY, true]]);
    expect(open.cohorts.map((x) => x.date)).toEqual(['2026-12-23']);
    expect(open.notes.some((n) => /Today is partial/.test(n))).toBe(true);
    const closed = payersBlock({ credits: c, before: [], range: { from: '2026-12-22', to: '2026-12-23' }, today: TODAY, asOf: asOfToday('12:00'), client: null });
    expect(closed.sameTimeCut).toBeNull();
  });

  it('same-time cut: today up to the clock vs the same clock time on the last 7 days', () => {
    const rows: PayRow[] = [
      row(TODAY, '09:00', 'A', 100),
      row(TODAY, '13:00', 'LATE', 100), // after asOf: not read yet
      row('2026-12-23', '09:30', 'A', 70), // A: first day 12-23, so repeat today
      row('2026-12-23', '11:59', 'B', 70),
      row('2026-12-23', '12:00', 'C', 999), // at the cut: excluded
      row('2026-12-17', '10:00', 'D', 140),
      row('2026-12-16', '10:00', 'E', 500), // 8 days back: outside the 7
    ];
    const b = payersBlock({ credits: credits(rows).filter((c) => c.ms < asOfToday('12:00')), before: [], range: { from: TODAY, to: TODAY }, today: TODAY, asOf: asOfToday('12:00'), client: null });
    expect(b.sameTimeCut).toEqual({
      upTo: '12:00',
      today: { owner: 100, payers: 1, new: 0, repeat: 1 },
      avg7: { owner: 40, payers: 0.4, new: 0.4, repeat: 0 },
    });
  });

  it('response carries counts only: no chat id anywhere', () => {
    const c = credits([row('2026-12-22', '10:00', '6809433050', 100), row('2026-12-22', '10:01', 'W'.repeat(40), 50, { web: true })]);
    const json = JSON.stringify(payersBlock({ credits: c, before: ['5550001111'], range: { from: '2026-12-22', to: TODAY }, today: TODAY, asOf: asOfToday('12:00'), client: null }));
    expect(json).not.toMatch(/6809433050|5550001111|WWWW/);
  });

  it('report line: yesterday plus the 7-day repeat average', () => {
    const rows: PayRow[] = [
      row('2026-12-22', '10:00', 'A', 100),
      row('2026-12-22', '11:00', 'A', 50),
      row('2026-12-22', '12:00', 'B', 1200), // ₹1,000+: gross only
      row('2026-12-22', '13:00', 'F', 300, { cheat_flagged: true }),
      row('2026-12-21', '10:00', 'A', 50), // A repeat on 12-22
      ...Array.from({ length: 7 }, (_, i) => row(`2026-12-${String(15 + i).padStart(2, '0')}`, '09:00', 'R', 50)), // R repeat 12-16..12-21
    ];
    expect(payersReportLine(credits(rows), [], '2026-12-22')).toBe(
      'Revenue ₹150 (gross ₹1,650) · 2 payments · 1 payers: 0 new, 1 repeat · 7-day avg repeat 1',
    );
  });
});

describe('fleetPayers (Overview, 2026-12-24)', () => {
  const { fleetPayers } = require('../monitor-payers');
  const c = (client: string, iso: string, chat: string, amount = 100, clean = true) => ({ client, ms: Date.parse(iso), chat, amount, revenue: clean ? amount : 0, gross: amount, clean });
  it('fleet and per-client new / repeat; today adds the same-time cut, a closed range does not', () => {
    const credits = [
      c('a1', '2026-10-28T05:00:00Z', 'x'), // today 10:30 IST, first ever: new
      c('a1', '2026-10-28T06:00:00Z', 'y'), // y paid before (before set): repeat
      c('b1', '2026-10-27T05:00:00Z', 'z'), // yesterday at 10:30 IST
    ];
    const today = fleetPayers({ credits, before: ['y'], range: { from: '2026-10-28', to: '2026-10-28' }, today: '2026-10-28', asOf: Date.parse('2026-10-28T10:12:00Z') });
    expect(today.totals).toEqual({ payers: 2, new: 1, repeat: 1 });
    expect(today.sameTimeCut.upTo).toBe('15:42');
    expect(today.clients.find((r: any) => r.clientId === 'a1')).toMatchObject({ payers: 2, new: 1, repeat: 1, cut: { today: { payers: 2 } } });
    expect(JSON.stringify(today)).not.toMatch(/"x"|"y"|"z"/);
    const closed = fleetPayers({ credits, before: ['y'], range: { from: '2026-10-27', to: '2026-10-27' }, today: '2026-10-28', asOf: Date.parse('2026-10-28T10:12:00Z') });
    expect(closed.sameTimeCut).toBeNull();
    expect(closed.clients[0].cut).toBeNull();
    expect(closed.totals).toEqual({ payers: 1, new: 1, repeat: 0 });
  });
});
