/**
 * New and repeat payers (owner 2026-12-24). Pure: fed the monitor's cached credit rows (pay_hist + pay_today,
 * monitor-merge.ts toCredit rules) and the chats that paid before that window (paidBeforeSql). Used by
 * GET /monitor/funnel (`payers` block, Users page) and the daily payment-health report, so both read one definition.
 *
 * Definitions (person = payment_event.chat_id):
 *  - a payment counts for people when toCredit says `clean` (under ₹1,000, chat not fake-marked); gross and owner
 *    revenue count every row, as /monitor/fleet does.
 *  - first day of a chat = the IST day of its first clean credit since the ledger start (2026-10-03).
 *  - new payer on a period (day or range) = first day inside the period; repeat payer = paid before the period.
 *    new + repeat = payers of the period.
 *  - with a client filter, payments and payers are that client's; the first day stays person-level (any client).
 * Chat ids never leave this module's callers: every output is a count or a sum.
 */
import { Credit } from './monitor-merge';
import { addDays, DateRange, datesBetween, DAY_MS, istDate, istDayStart } from './monitor-time';
import { ratio, round } from './monitor-util';

/** First IST day of payment_event (ledger start). "First ever" means since this day. */
export const PAYERS_LEDGER_FROM = '2026-10-03';
/** First IST day with web (browser) payments in payment_event (backfill). */
export const PAYERS_WEB_FROM = '2026-12-16';
/** Return windows (days after the cohort day) for new payers and for all payers. */
export const RETURN_DAYS_NEW = [1, 3, 7, 14] as const;
export const RETURN_DAYS_ALL = [1, 3, 7] as const;
/** Days averaged by the same-time cut and the report's repeat average. */
export const SAME_TIME_DAYS = 7;

export const PAYERS_NOTES: readonly string[] = [
  'New payers = first ever payment (since 2026-10-03, the ledger start). Repeat payers = also paid before the day (or before the range).',
  'Web visitors are anonymous browser ids: one person on two browsers, or on web and Telegram, counts twice, so repeats are undercounted. Web history starts 2026-12-16.',
  'Fake-marked chats count in gross, not in payers. Payments of ₹1,000 or more are never revenue.',
];

/** Chats -> first IST day. `before` = chats with a clean credit before the credits' window (first day earlier than any day here). */
export type FirstDays = Map<string, string>;
const BEFORE = '0000-00-00';

export function firstDays(credits: Credit[], before: Iterable<string>): FirstDays {
  const out: FirstDays = new Map();
  for (const chat of before) out.set(String(chat), BEFORE);
  for (const c of credits) {
    if (!c.clean) continue;
    const d = istDate(c.ms);
    const cur = out.get(c.chat);
    if (cur === undefined || d < cur) out.set(c.chat, d);
  }
  return out;
}

export interface PayerSlice {
  owner: number;
  gross: number;
  flagged: number;
  payments: number;
  payers: number;
  new: number;
  repeat: number;
  /** payers with 2+ payments in the period */
  multi: number;
  /** payments - payers */
  extraPayments: number;
  newRevenue: number;
  repeatRevenue: number;
  /** owner / payments */
  avgPayment: number | null;
  /** owner / payers (the monitor's avgTicket) */
  avgPerPayer: number | null;
}

export interface PayerDay {
  date: string;
  /** today: the day is not over (compare it only with sameTimeCut) */
  partial: boolean;
  all: PayerSlice;
  tg: PayerSlice;
  web: PayerSlice;
}

/** Day cohort: share of the day's payers with another payment 1..k days later. null = window not closed yet (d + k > yesterday). */
export interface PayerCohort {
  date: string;
  newN: number;
  new: { r1: number | null; r3: number | null; r7: number | null; r14: number | null };
  allN: number;
  all: { r1: number | null; r3: number | null; r7: number | null };
}

/**
 * Newest complete return rate for one window k (U6-1): the cohort days from..to all have d + k closed, pooled
 * (returned payer-days / payer-days). to = min(range end, yesterday - k); the span has the range's length, at least
 * 7 days, and never starts before the first loaded credit day. all = null for k = 14 (not a window for all payers).
 */
export interface LatestReturn {
  from: string;
  to: string;
  newN: number;
  new: number | null;
  allN: number;
  all: number | null;
}

export interface PayerClient {
  clientId: string;
  owner: number;
  gross: number;
  payments: number;
  payers: number;
  new: number;
  repeat: number;
}

export interface CutCounts {
  owner: number;
  payers: number;
  new: number;
  repeat: number;
}

/** Today up to `upTo` (IST clock) vs the same clock time on each of the last 7 closed days. */
export interface SameTimeCut {
  upTo: string;
  today: CutCounts;
  avg7: CutCounts;
}

export interface PayersBlock {
  range: DateRange;
  ledgerFrom: string;
  webFrom: string;
  /** whole range: new = first ever payment in the range, repeat = paid before the range */
  totals: PayerSlice;
  days: PayerDay[];
  cohorts: PayerCohort[];
  /** newest closed window per return length; null = no closed cohort day in the loaded credits */
  latestReturns: { r1: LatestReturn | null; r3: LatestReturn | null; r7: LatestReturn | null; r14: LatestReturn | null };
  clients: PayerClient[];
  sameTimeCut: SameTimeCut | null;
  notes: string[];
}

const isWeb = (c: Credit) => c.web === true;

/** One period's slice over credits already limited to the period and scope; new/repeat against `periodFrom`. */
export function sliceOf(credits: Credit[], first: FirstDays, periodFrom: string): PayerSlice {
  let owner = 0;
  let gross = 0;
  let payments = 0;
  const perChat = new Map<string, { n: number; rev: number }>();
  for (const c of credits) {
    owner += c.revenue;
    gross += c.gross;
    if (!c.clean) continue;
    payments += 1;
    const e = perChat.get(c.chat) ?? { n: 0, rev: 0 };
    e.n += 1;
    e.rev += c.revenue;
    perChat.set(c.chat, e);
  }
  let neu = 0;
  let rep = 0;
  let multi = 0;
  let newRevenue = 0;
  let repeatRevenue = 0;
  for (const [chat, e] of perChat) {
    if (e.n >= 2) multi += 1;
    const fd = first.get(chat) ?? periodFrom;
    if (fd < periodFrom) {
      rep += 1;
      repeatRevenue += e.rev;
    } else {
      neu += 1;
      newRevenue += e.rev;
    }
  }
  const payers = perChat.size;
  return {
    owner,
    gross,
    flagged: gross - owner,
    payments,
    payers,
    new: neu,
    repeat: rep,
    multi,
    extraPayments: payments - payers,
    newRevenue,
    repeatRevenue,
    avgPayment: payments ? round(owner / payments, 2) : null,
    avgPerPayer: payers ? round(owner / payers, 2) : null,
  };
}

const inScope = (client: string | null) => (c: Credit) => client === null || c.client === client;

/** Credits bucketed by IST day (scope applied). */
function byDay(credits: Credit[], client: string | null): Map<string, Credit[]> {
  const out = new Map<string, Credit[]>();
  const ok = inScope(client);
  for (const c of credits) {
    if (!ok(c)) continue;
    const d = istDate(c.ms);
    const arr = out.get(d);
    if (arr) arr.push(c);
    else out.set(d, [c]);
  }
  return out;
}

export function payerDays(credits: Credit[], first: FirstDays, range: DateRange, today: string, client: string | null): PayerDay[] {
  const days = byDay(credits, client);
  return datesBetween(range.from, range.to).map((date) => {
    const rows = days.get(date) ?? [];
    return {
      date,
      partial: date === today,
      all: sliceOf(rows, first, date),
      tg: sliceOf(rows.filter((c) => !isWeb(c)), first, date),
      web: sliceOf(rows.filter(isWeb), first, date),
    };
  });
}

/** Chat -> IST days with a clean credit (scope applied), and the return test "paid again 1..k days after d". */
function returnsOf(days: Map<string, Credit[]>) {
  const chatDays = new Map<string, Set<string>>();
  for (const [d, rows] of days) {
    for (const c of rows) {
      if (!c.clean) continue;
      const s = chatDays.get(c.chat) ?? new Set<string>();
      s.add(d);
      chatDays.set(c.chat, s);
    }
  }
  return (chat: string, d: string, k: number) => {
    const s = chatDays.get(chat);
    if (!s) return false;
    for (let i = 1; i <= k; i++) if (s.has(addDays(d, i))) return true;
    return false;
  };
}

/** The day's clean payers, and those among them whose first day is that day (new payers). */
function dayPayers(days: Map<string, Credit[]>, first: FirstDays, date: string) {
  const payers = [...new Set((days.get(date) ?? []).filter((c) => c.clean).map((c) => c.chat))];
  return { payers, fresh: payers.filter((c) => (first.get(c) ?? date) >= date) };
}

export function payerCohorts(credits: Credit[], first: FirstDays, range: DateRange, today: string, client: string | null): PayerCohort[] {
  const yesterday = addDays(today, -1);
  const days = byDay(credits, client);
  const returned = returnsOf(days);
  const rate = (chats: string[], d: string, k: number) =>
    addDays(d, k) > yesterday || !chats.length ? null : ratio(chats.filter((c) => returned(c, d, k)).length, chats.length);
  const out: PayerCohort[] = [];
  for (const date of datesBetween(range.from, range.to > yesterday ? yesterday : range.to)) {
    const { payers, fresh } = dayPayers(days, first, date);
    out.push({
      date,
      newN: fresh.length,
      new: { r1: rate(fresh, date, 1), r3: rate(fresh, date, 3), r7: rate(fresh, date, 7), r14: rate(fresh, date, 14) },
      allN: payers.length,
      all: { r1: rate(payers, date, 1), r3: rate(payers, date, 3), r7: rate(payers, date, 7) },
    });
  }
  return out;
}

/** Minimum cohort days pooled by latestReturns (one day alone is too noisy). */
export const LATEST_RETURN_MIN_DAYS = 7;

/** See LatestReturn. Reads only the credits already loaded (no extra query). */
export function latestReturns(credits: Credit[], first: FirstDays, range: DateRange, today: string, client: string | null): PayersBlock['latestReturns'] {
  const yesterday = addDays(today, -1);
  const days = byDay(credits, client);
  const returned = returnsOf(days);
  const loadedFrom = [...days.keys()].sort()[0] ?? null;
  const span = Math.max(LATEST_RETURN_MIN_DAYS, datesBetween(range.from, range.to).length);
  const one = (k: number, withAll: boolean): LatestReturn | null => {
    const lastClosed = addDays(yesterday, -k);
    const to = range.to < lastClosed ? range.to : lastClosed;
    let from = addDays(to, -(span - 1));
    if (loadedFrom === null || to < loadedFrom) return null;
    if (from < loadedFrom) from = loadedFrom;
    let newN = 0, newBack = 0, allN = 0, allBack = 0;
    for (const d of datesBetween(from, to)) {
      const { payers, fresh } = dayPayers(days, first, d);
      newN += fresh.length;
      newBack += fresh.filter((c) => returned(c, d, k)).length;
      allN += payers.length;
      allBack += payers.filter((c) => returned(c, d, k)).length;
    }
    return { from, to, newN, new: ratio(newBack, newN), allN, all: withAll ? ratio(allBack, allN) : null };
  };
  return { r1: one(1, true), r3: one(3, true), r7: one(7, true), r14: one(14, false) };
}

export function payerClients(credits: Credit[], first: FirstDays, range: DateRange, client: string | null): PayerClient[] {
  const start = istDayStart(range.from);
  const end = istDayStart(addDays(range.to, 1));
  const by = new Map<string, Credit[]>();
  for (const c of credits) {
    if (!c.client || c.ms < start || c.ms >= end || (client !== null && c.client !== client)) continue;
    const arr = by.get(c.client);
    if (arr) arr.push(c);
    else by.set(c.client, [c]);
  }
  return [...by.entries()]
    .map(([clientId, rows]) => {
      const s = sliceOf(rows, first, range.from);
      return { clientId, owner: s.owner, gross: s.gross, payments: s.payments, payers: s.payers, new: s.new, repeat: s.repeat };
    })
    .sort((a, b) => b.owner - a.owner || a.clientId.localeCompare(b.clientId));
}

const cutOf = (rows: Credit[], first: FirstDays, date: string): CutCounts => {
  const s = sliceOf(rows, first, date);
  return { owner: s.owner, payers: s.payers, new: s.new, repeat: s.repeat };
};

/** Today's credits before `asOf` vs each of the last 7 days up to the same IST clock time. */
export function sameTimeCut(credits: Credit[], first: FirstDays, today: string, asOf: number, client: string | null): SameTimeCut {
  const ok = inScope(client);
  const cutMs = Math.max(0, Math.min(DAY_MS, asOf - istDayStart(today)));
  const window = (date: string) => {
    const s = istDayStart(date);
    return credits.filter((c) => ok(c) && c.ms >= s && c.ms < s + cutMs);
  };
  const past = Array.from({ length: SAME_TIME_DAYS }, (_, i) => addDays(today, -(i + 1))).map((d) => cutOf(window(d), first, d));
  const avg = (k: keyof CutCounts) => round(past.reduce((t, p) => t + p[k], 0) / SAME_TIME_DAYS, 1);
  const hh = Math.floor(cutMs / 3_600_000);
  const mm = Math.floor((cutMs % 3_600_000) / 60_000);
  return {
    upTo: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
    today: cutOf(window(today), first, today),
    avg7: { owner: avg('owner'), payers: avg('payers'), new: avg('new'), repeat: avg('repeat') },
  };
}

/**
 * The funnel `payers` block. `credits` must cover the range, the 14 days after it (cohorts) and the 7 days before
 * today (same-time cut); `before` = chats with a clean credit before the first credit row (all history).
 * `asOf` = time today's credits were read (same-time cut).
 */
export function payersBlock(input: {
  credits: Credit[];
  before: Iterable<string>;
  range: DateRange;
  today: string;
  asOf: number;
  client: string | null;
}): PayersBlock {
  const { credits, range, today, asOf, client } = input;
  const first = firstDays(credits, input.before);
  const start = istDayStart(range.from);
  const end = istDayStart(addDays(range.to, 1));
  const inRange = credits.filter((c) => c.ms >= start && c.ms < end && inScope(client)(c));
  const notes = [...PAYERS_NOTES];
  if (range.to === today) notes.push(`Today is partial: compare it only with the same time on the last ${SAME_TIME_DAYS} days.`);
  return {
    range,
    ledgerFrom: PAYERS_LEDGER_FROM,
    webFrom: PAYERS_WEB_FROM,
    totals: sliceOf(inRange, first, range.from),
    days: payerDays(credits, first, range, today, client),
    cohorts: payerCohorts(credits, first, range, today, client),
    latestReturns: latestReturns(credits, first, range, today, client),
    clients: payerClients(credits, first, range, client),
    sameTimeCut: range.to === today ? sameTimeCut(credits, first, today, asOf, client) : null,
    notes,
  };
}

/** Yesterday's line for the payment-health report; `credits` cover the 7 days before `day` and `day`. */
export function payersReportLine(credits: Credit[], before: Iterable<string>, day: string): string {
  const first = firstDays(credits, before);
  const daySlice = (d: string) => {
    const s = istDayStart(d);
    return sliceOf(credits.filter((c) => c.ms >= s && c.ms < s + DAY_MS), first, d);
  };
  const y = daySlice(day);
  const prev = Array.from({ length: SAME_TIME_DAYS }, (_, i) => daySlice(addDays(day, -(i + 1))).repeat);
  const avgRepeat = Math.round(prev.reduce((t, n) => t + n, 0) / SAME_TIME_DAYS);
  const inr = (n: number) => '₹' + Math.round(n).toLocaleString('en-IN');
  return `Revenue ${inr(y.owner)} (gross ${inr(y.gross)}) · ${y.payments} payments · ${y.payers} payers: ${y.new} new, ${y.repeat} repeat · 7-day avg repeat ${avgRepeat}`;
}

/** Overview (GET /monitor/fleet `payers`): new and repeat payers for the range, fleet and per client; Today adds the same-time cut. */
export interface FleetPayers {
  range: DateRange;
  totals: { payers: number; new: number; repeat: number };
  sameTimeCut: SameTimeCut | null;
  clients: { clientId: string; payers: number; new: number; repeat: number; cut: { today: CutCounts; avg7: CutCounts } | null }[];
}

export function fleetPayers(input: { credits: Credit[]; before: Iterable<string>; range: DateRange; today: string; asOf: number }): FleetPayers {
  const { credits, range, today, asOf } = input;
  const first = firstDays(credits, input.before);
  const start = istDayStart(range.from);
  const end = istDayStart(addDays(range.to, 1));
  const t = sliceOf(credits.filter((c) => c.ms >= start && c.ms < end), first, range.from);
  const withCut = range.to === today;
  return {
    range,
    totals: { payers: t.payers, new: t.new, repeat: t.repeat },
    sameTimeCut: withCut ? sameTimeCut(credits, first, today, asOf, null) : null,
    clients: payerClients(credits, first, range, null).map((c) => {
      const cut = withCut ? sameTimeCut(credits, first, today, asOf, c.clientId) : null;
      return { clientId: c.clientId, payers: c.payers, new: c.new, repeat: c.repeat, cut: cut ? { today: cut.today, avg7: cut.avg7 } : null };
    }),
  };
}
