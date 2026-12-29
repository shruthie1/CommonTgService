/**
 * Web chat funnel (owner 2026-12-24). Pure: fed the monitor's cached rows, returns counts only (no visitor or chat ids).
 * Used by GET /monitor/funnel (`webFunnel` block, Users page).
 *
 * One cohort (review 2026-12-24): the visitors whose funnelOpenedAt (first ever open) falls in the range (IST days),
 * scoped to the client filter. Every step counts only visitors of that cohort, so each step is a subset of "opened".
 * A visitor = webUserId + client (one webChatUsers doc); its chat id = webChatIdOf(webUserId).
 * Later steps count what the cohort did up to the range end (capped at now), the same window for every step: a closed
 * range only holds credits up to its end (pay_hist), and a fixed window keeps a range's numbers stable.
 *
 *  - first_message / payment_prompt / watched_show: the visitor's funnelFirstMessageAt / funnelPaymentPromptAt /
 *    firstShowAt inside the range.
 *  - uploaded: paymentProofs rows (chatId web_*) of the visitor's chat and client inside the range. Slightly undercounts.
 *  - credited: clean web credits (monitor-merge toCredit: voided rows are not in payment_event_owner, fake-marked chats
 *    and ₹1,000+ are not clean) of the visitor's chat and client inside the range. Same rule as payers. A web credit
 *    is a payment_event row with mobile 'web' (Credit.web), never a chat id prefix: a visitor linked to a Telegram chat
 *    (webChatUsers.telegramChatId, 2026-12-29) has new rows under that chat id and old rows under web_<id>; both count.
 *  - paid_again: credited visitors with a clean credit in the range on a later IST day than their first ever one.
 *    Subset of credited. watched_show and paid_again are not ordered against each other or against credited.
 *    A linked visitor's first day is its first WEB credit under the Telegram chat id (its Telegram payments do not
 *    count), or its first web_<id> credit when earlier.
 *  - trackedFrom: first IST day the step has data. No step counts before "opened" is tracked (the earliest
 *    funnelOpenedAt): null = no stamp yet, so the page says "tracking starts when this goes live" instead of 0.
 */
import { webChatIdOf } from '../web-chat/web-chat.service';
import { Credit } from './monitor-merge';
import { FirstDays, PAYERS_WEB_FROM } from './monitor-payers';
import { addDays, DateRange, istDate, istDayStart } from './monitor-time';

/** One webChatUsers doc, projected: visitor id, client, step stamps (ms). */
export interface WebUserRow {
  u: string;
  c: string | null;
  opened?: number | null;
  firstMessage?: number | null;
  paymentPrompt?: number | null;
  firstShow?: number | null;
  /** linked Telegram chat id (webChatUsers.telegramChatId): in memory only, never in a response */
  tg?: string | null;
}
/** One web paymentProofs row, projected. */
export interface WebProofRow {
  chat: string;
  c: string | null;
  ms: number;
}

export const WEB_FUNNEL_STEPS = ['opened', 'first_message', 'payment_prompt', 'uploaded', 'credited', 'watched_show', 'paid_again'] as const;
export type WebFunnelStepKey = (typeof WEB_FUNNEL_STEPS)[number];

export interface WebFunnelStep {
  key: WebFunnelStepKey;
  /** distinct visitors of the cohort; null when the step has no data yet (trackedFrom null) */
  visitors: number | null;
  trackedFrom: string | null;
}
export interface WebFunnelBlock {
  available: true;
  range: DateRange;
  /** every step counts only the visitors who opened the chat in the range */
  cohort: 'opened_in_range';
  /** later steps count up to the range end (capped at now) */
  stepsUntil: 'range_end';
  steps: WebFunnelStep[];
  notes: string[];
}
export interface WebFunnelUnavailable {
  available: false;
  range: DateRange;
  steps: null;
  notes: string[];
}

export const WEB_FUNNEL_NOTES: readonly string[] = [
  'Visitors who first opened the chat in the range (IST); every step counts only them, up to the range end. Uploads slightly undercount. Paid again = paid on a later day than the first payment.',
];

type UserField = 'opened' | 'firstMessage' | 'paymentPrompt' | 'firstShow';
const USER_STEP: Partial<Record<WebFunnelStepKey, UserField>> = {
  opened: 'opened',
  first_message: 'firstMessage',
  payment_prompt: 'paymentPrompt',
  watched_show: 'firstShow',
};

export function webFunnelBlock(a: {
  users: WebUserRow[];
  proofs: WebProofRow[];
  credits: Credit[];
  first: FirstDays;
  range: DateRange;
  client: string | null;
  asOf: number;
}): WebFunnelBlock {
  const start = istDayStart(a.range.from);
  const end = Math.min(istDayStart(addDays(a.range.to, 1)), a.asOf);
  const inRange = (ms: number | null | undefined): ms is number => typeof ms === 'number' && ms >= start && ms < end;
  const mine = (c: string | null) => a.client === null || c === a.client;
  const firstStamp = (f: UserField): string | null => {
    let min: number | null = null;
    for (const r of a.users) {
      const v = r[f];
      if (typeof v === 'number' && (min === null || v < min)) min = v;
    }
    return min === null ? null : istDate(min);
  };

  // the cohort: docs (visitor + client) opened in the range; chat -> clients it opened on
  const cohort = a.users.filter((r) => mine(r.c) && inRange(r.opened));
  const opened = new Map<string, Set<string | null>>();
  for (const r of cohort) {
    const chat = webChatIdOf(r.u);
    let cs = opened.get(chat);
    if (!cs) opened.set(chat, (cs = new Set()));
    cs.add(r.c);
  }
  const member = (chat: string, c: string | null) => opened.get(chat)?.has(c) === true;
  // linked visitors: ledger (Telegram) chat id -> client -> the visitors' web chat ids
  const linked = new Map<string, Map<string | null, Set<string>>>();
  for (const r of cohort) {
    const tg = typeof r.tg === 'string' ? r.tg.trim() : '';
    if (!tg) continue;
    let byClient = linked.get(tg);
    if (!byClient) linked.set(tg, (byClient = new Map()));
    let chats = byClient.get(r.c);
    if (!chats) byClient.set(r.c, (chats = new Set()));
    chats.add(webChatIdOf(r.u));
  }
  // first web credit day per ledger chat (a linked chat's Telegram credits are not web)
  const webFirst = new Map<string, string>();
  for (const c of a.credits) {
    if (c.web !== true || !c.clean || !linked.has(c.chat)) continue;
    const d = istDate(c.ms);
    const f = webFirst.get(c.chat);
    if (f === undefined || d < f) webFirst.set(c.chat, d);
  }

  const userStep = (f: UserField): number => {
    const s = new Set<string>();
    for (const r of cohort) if (inRange(r[f])) s.add(r.u);
    return s.size;
  };
  const uploaded = new Set<string>();
  for (const p of a.proofs) if (inRange(p.ms) && member(p.chat, p.c)) uploaded.add(p.chat);
  const credited = new Set<string>();
  const again = new Set<string>();
  const firstOf = (webChat: string, ledger: string | null): string | undefined => {
    const own = a.first.get(webChat);
    const viaLedger = ledger === null ? undefined : webFirst.get(ledger);
    return own === undefined ? viaLedger : viaLedger === undefined || own < viaLedger ? own : viaLedger;
  };
  const visitorLedger = new Map<string, string>();
  for (const [tg, byClient] of linked) for (const chats of byClient.values()) for (const w of chats) visitorLedger.set(w, tg);
  for (const c of a.credits) {
    if (c.web !== true || !c.clean || !inRange(c.ms)) continue;
    const visitors = member(c.chat, c.client) ? [c.chat] : [...(linked.get(c.chat)?.get(c.client) ?? [])];
    for (const w of visitors) {
      credited.add(w);
      const f = firstOf(w, visitorLedger.get(w) ?? null);
      if (f !== undefined && f < istDate(c.ms)) again.add(w);
    }
  }

  const openedFrom = firstStamp('opened');
  const later = (d: string | null) => (d === null || openedFrom === null ? null : d > openedFrom ? d : openedFrom);
  const steps: WebFunnelStep[] = WEB_FUNNEL_STEPS.map((key) => {
    const f = USER_STEP[key];
    const trackedFrom = later(f ? firstStamp(f) : PAYERS_WEB_FROM);
    if (trackedFrom === null) return { key, visitors: null, trackedFrom };
    const n = f ? userStep(f) : key === 'uploaded' ? uploaded.size : key === 'credited' ? credited.size : again.size;
    return { key, visitors: n, trackedFrom };
  });
  return { available: true, range: a.range, cohort: 'opened_in_range', stepsUntil: 'range_end', steps, notes: [...WEB_FUNNEL_NOTES] };
}

export function webFunnelUnavailable(range: DateRange): WebFunnelUnavailable {
  return { available: false, range, steps: null, notes: ['Web chat funnel unavailable: the web data could not be read.'] };
}
