/**
 * Revenue by receiving UPI id (GET /monitor/upi-revenue), pure. No I/O here: the service passes the rows.
 *
 * Source (owner 2026-12-20, "cards and tables should match"): the credit rows of Postgres payment_event_owner, the
 * same rows the Monitor revenue cards read (monitor-sql.ts paymentRowsSql), so the table total equals the card total
 * by construction. Each row's payee read comes from its paymentProofs row (payment_event.proof_id); a row with no proof
 * id, or whose proof is gone, goes to the "other" row (upiRowsFromLedger). Grouped by the payee UPI id read from the
 * receipt (payeeUpiId). One row per UPI id, never per bank account (owner 2026-11-22):
 * an account with two ids shows two rows; the account tag is a label only. A receipt id is mapped to one of our
 * configured ids (Mongo `upi-ids` doc + every client's qrId/gpayId): exact, else a unique id that contains the
 * read piece (receipts cut ids: "8000073302@fbpe", "paytmqr…0101rgcf…"), else a unique id within 2 edits (OCR
 * typos: "sx40" for "sx4o").
 *
 * Rules (owner 2026-12-28; measured on 1,271 credited receipts whose id was known, id hidden). A credit
 * whose id is not read or not ours, with one of our banking names read, goes to the first id found by (rule):
 *   'id'         the payee id read on the receipt matches one of ours (matchUpi).
 *   'qr'         the client's QR at payment time carries the name read. QR at payment time = the id most read on that
 *                client's own id-matched receipts within UPI_CLIENT_INFER_MS of the credit (no history is stored);
 *                then the client's current qrId.
 *   'gpay'       else the client's current gpayId carries the name.
 *   'chat'       else the same chat's last EARLIER receipt with an id of ours and the same name read: that id (by
 *                chatId alone: measured 27/28 right, 22/23 when also keyed by client).
 *   'configured' else the one id the name is on, when that id's names are configured (upi-labels `names`).
 * An id with a start date (upi-labels `since`) takes no credit by rule before it; after it, a client whose current
 * qrId it is uses it first, whatever its receipts of the day before show.
 * Nothing found: no id read = the "UPI not shown" row (kind 'other', key 'noupi', reason 'no_upi'); an id read that is
 * not ours = the "other" row (reason 'foreign'). No shared-link rule, and no guess from a learned name only one id has.
 * Names of an id (idNamesOf): its configured `names` tags on upi-labels, else the majority name read on its matched
 * receipts of the loaded 7 days (UPI_ACCOUNT_MIN_READS+ reads and UPI_NAME_MIN_SHARE+ of them). `match` stays
 * 'id' | 'name' | 'none' (every non-id rule is 'name'); `rule` says which rule. Rows split their ₹ by rule (byRule);
 * nameRupees / nameCredits are the non-id rules together. The total is the credited total under the owner's revenue
 * rules either way.
 *
 * Owner revenue rules, as the cards apply them (monitor-merge.ts toCredit): voided rows (payment_void, CMS Uncredit) are
 * out; every credit of a chat marked fake in Postgres (payment_event.is_fake, set by fake_payment_mark: CMS fake-payment
 * mark, Telegram and web) is out; any credit of ₹1,000 or more is out.
 *
 * Labels (owner 2026-11-23): an id can carry an explicit owner label (RL, RG, LS…) in the Mongo `upi-labels` collection
 * ({ upiId, label }; not the upi-ids doc, whose GET is a vcui/payment-local contract). Every id with the same label
 * collapses into ONE row (kind 'label', key 'l' + label) with the per-id split in `upis`; its drill-down returns the
 * credits of all its ids. An id with no label keeps its own row and gets `suggestedLabel`: the one banking name read on
 * its receipts in the last 7 days (every read agreeing, 1+ reads). The suggestion is never applied here.
 * "Laxmi" (owner 2026-11-23): a payee name read with the "Laxmi" spelling means a fake receipt. Such credits never go
 * under an id or a label: they form one flagged row (kind 'laxmi', key 'laxmi'). Totals are unchanged by both.
 *
 * Output never carries a full UPI id or a payee name: ids are cut to the last 4 of the local part plus the
 * handle ("****3302@fbpe"); the tag is the initials of the banking name read most often on that id's receipts.
 * Row summaries carry no chat id. Drill-down items (upiRowItems, GET /monitor/upi-revenue/items) do carry the
 * full chatId, with clientId, telegramMsgId and username, so the UI can link each credit to its chat.
 * Only main QR ids get a tag (some client's qrId now, or a qrId* key of the upi-ids doc): on low-count gpay ids
 * the most frequent name read is noise (owner 2026-11-22), so gpay-only and other ids stay untagged.
 */

import { createHash } from 'crypto';

export const UPI_WINDOWS = ['today', '7d'] as const;
export type UpiWindow = (typeof UPI_WINDOWS)[number];
/** Owner rule 2026-10-25: a credit of ₹1,000 or more is never real. */
export const UPI_BIG_CREDIT = 1000;
/** Shortest read piece (letters and digits) that may match one of our ids by containment. */
export const UPI_MIN_PIECE = 4;
/** Shortest local part that may match one of our ids within UPI_MAX_EDITS. */
export const UPI_MIN_EDIT_LEN = 8;
export const UPI_MAX_EDITS = 2;

/** Our banking names (tg-platform paid-to-us.ts OUR_PAYEE_NAMES). Used only for the row tag (initials). */
const OUR_BANKING_NAMES = ['Ravva Lakshmi', 'Lakshmi Stores', 'Girls Community', 'Reddy Girl', 'Shetty Saikumar', 'Shetty Srinivas'];
/** "Lakshmi Store" and "Lakshmi Stores" are one name (owner 2026-11-23): names are compared with "stores" read as "store". */
const storeForm = (s: string) => s.replace(/stores/g, 'store');
const NAME_FORMS = OUR_BANKING_NAMES.map((name) => {
  const words = storeForm(name.toLowerCase()).split(' ');
  return { tag: words.map((w) => w[0].toUpperCase()).join(''), forms: [words.join(''), [...words].reverse().join('')] };
});

/** An id belongs to an account only after this many matched receipts read that banking name. */
export const UPI_ACCOUNT_MIN_READS = 2;
/** Share of an id's name reads the majority name needs (one misread in five keeps the name). */
export const UPI_NAME_MIN_SHARE = 0.8;
/** The client's QR at payment time is read from its own receipts within this distance of the credit. */
export const UPI_CLIENT_INFER_MS = 86_400_000;

/** How a credit got its id (header: Rules). */
export type UpiRule = 'id' | 'qr' | 'gpay' | 'chat' | 'configured';
export const UPI_RULES: readonly UpiRule[] = ['id', 'qr', 'gpay', 'chat', 'configured'];
export type UpiRuleSums = Record<UpiRule, { rupees: number; credits: number }>;
const newRuleSums = (): UpiRuleSums => ({ id: { rupees: 0, credits: 0 }, qr: { rupees: 0, credits: 0 }, gpay: { rupees: 0, credits: 0 }, chat: { rupees: 0, credits: 0 }, configured: { rupees: 0, credits: 0 } });
/** Why a credit is on an other row: 'no_upi' = no payee id read and no rule placed it; 'foreign' = an id read, not ours. */
export type UpiOtherReason = 'no_upi' | 'foreign';

/** A payee name read with the "Laxmi" spelling (owner: "laxm is fake"): some word contains "laxm", any case, so a name
 *  read joined ("RAVVALAXMI") counts. Words are split on non-letters, so letters joined across words ("Vilax Mishra")
 *  never match; "lakshmi" never contains "laxm". */
export function isLaxmiName(name: unknown): boolean {
  return String(name ?? '').toLowerCase().split(/[^a-z]+/).some((w) => w.includes('laxm'));
}

/** Owner label of an id in the upi-labels collection: 1-8 letters or digits, upper case. Anything else is no label. */
export const UPI_LABEL = /^[A-Z0-9]{1,8}$/;

export interface UpiLabelRow {
  upiId?: unknown;
  label?: unknown;
  /** Banking-name tags the owner configured on the id (['LS', 'SS']); optional, old rows have none. */
  names?: unknown;
  /** When the id came into use (Date); optional. No rule places an earlier credit on it. */
  since?: unknown;
}

/** A configured name tag: the bankingTag() initials, 1-8 upper-case letters. */
export const UPI_NAME_TAG = /^[A-Z]{1,8}$/;

/** Normalised id -> configured name tags, from upi-labels `names`; invalid tags dropped, ids with none skipped. */
export function namesOfIds(rows: UpiLabelRow[] | undefined): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const r of rows ?? []) {
    if (typeof r?.upiId !== 'string' || !r.upiId.includes('@') || !Array.isArray(r.names)) continue;
    const tags = new Set(r.names.filter((v): v is string => typeof v === 'string').map((v) => v.trim().toUpperCase()).filter((v) => UPI_NAME_TAG.test(v)));
    if (tags.size) out.set(normUpi(r.upiId), tags);
  }
  return out;
}

/** Normalised id -> ms it came into use, from upi-labels `since`; rows with no valid date are skipped. */
export function sinceOfIds(rows: UpiLabelRow[] | undefined): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows ?? []) {
    if (typeof r?.upiId !== 'string' || !r.upiId.includes('@') || !(r.since instanceof Date)) continue;
    const t = r.since.getTime();
    if (Number.isFinite(t)) out.set(normUpi(r.upiId), t);
  }
  return out;
}

/** Normalised id -> label, from upi-labels rows; rows with no id or an invalid label are skipped. */
export function labelsOfIds(rows: UpiLabelRow[] | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of rows ?? []) {
    if (typeof r?.upiId !== 'string' || !r.upiId.includes('@') || typeof r.label !== 'string') continue;
    const label = r.label.trim().toUpperCase();
    if (UPI_LABEL.test(label)) out.set(normUpi(r.upiId), label);
  }
  return out;
}

/**
 * Fields read from paymentProofs (never image / ocr). The drill-down (GET /monitor/upi-revenue/items) also needs the
 * proof's ids, persona and times to link the chat and the review and to load the screenshot through the existing
 * image route; verdict.outcome tells a legacy row (no archived file) apart.
 */
export const UPI_PROOF_PROJECTION = {
  chatId: 1, clientId: 1, payeeUpiId: 1, payeeName: 1, creditAmount: 1, amount: 1, servedAt: 1, 'uncredited.state': 1,
  proofId: 1, profile: 1, telegramMsgId: 1, createdAt: 1, 'verdict.outcome': 1,
};

export interface UpiProofRow {
  chatId?: unknown;
  clientId?: string;
  payeeUpiId?: string | null;
  payeeName?: string | null;
  creditAmount?: number | null;
  amount?: number | null;
  uncredited?: { state?: string } | null;
  _id?: unknown;
  proofId?: string | null;
  profile?: string | null;
  telegramMsgId?: number | null;
  servedAt?: Date | string | null;
  createdAt?: Date | string | null;
  verdict?: { outcome?: string | null } | null;
}

export interface UpiClientRow {
  clientId?: string;
  qrId?: string | null;
  gpayId?: string | null;
}

export interface UpiRevenueRow {
  /** Stable row key for the drill-down: 'other', 'noupi', 'laxmi', 'l' + label, or 'u' + 12 hex of sha256(normalised
   *  id). Never the id itself. */
  key: string;
  /** Masked id ("****3302@fbpe"); null on the other, noupi, laxmi and label rows. */
  id: string | null;
  /** 'qr' = some client's qrId, 'gpay' = some client's gpayId (and no qrId), 'listed' = upi-ids doc only, 'label' = every
   *  id of one owner label, 'laxmi' = credits whose payee name reads "Laxmi" (suspect fake), 'other' (two rows: see
   *  `reason`). */
  kind: 'qr' | 'gpay' | 'listed' | 'label' | 'laxmi' | 'other';
  /** Other rows only: 'no_upi' = "UPI not shown" (key 'noupi'), 'foreign' = an id read that is not ours (key 'other'). */
  reason?: UpiOtherReason;
  /** ₹ and credits of this row by the rule that placed them; 'id' = read from receipts. Zero on other and laxmi rows. */
  byRule?: UpiRuleSums;
  /** Owner label of the id (upi-labels); on a label row, its label. null when the id has none. */
  label: string | null;
  /** Unlabelled id rows only: the label the banking name read on its receipts suggests (owner approves it). */
  suggestedLabel: string | null;
  /** Label rows only: one row per id under the label (each with its own key), ₹ desc. */
  upis?: UpiRevenueRow[];
  /** Banking-name initials (RL, RG, GC, LS…) read most often on this id's receipts. Main QR ids only (a client's
   *  qrId, or a qrId* key of the upi-ids doc); null on every other id and when no name was read. */
  tag: string | null;
  rupees: number;
  payers: number;
  credits: number;
  /** Part of rupees / credits put on this id by the banking name read (no id read or matched); 0 on the other row. */
  nameRupees: number;
  nameCredits: number;
  /** rupees ÷ total rupees, 0-1 (4 dp); 0 when the total is 0. */
  share: number;
  /** Clients whose qrId is this id now. */
  qrClients: string[];
  /** Clients whose gpayId is this id now. */
  gpayClients: string[];
}

export interface UpiRevenueFold {
  rows: UpiRevenueRow[];
  total: { rupees: number; payers: number; credits: number };
  /** Credits put on an id by the banking name read (sum of the rows' nameRupees / nameCredits). */
  nameMatched: { rupees: number; credits: number };
  /** Every counted credit placed on an id, by rule (sum of the rows' byRule). */
  byRule?: UpiRuleSums;
  excluded: { fakeRupees: number; fakeCredits: number; bigRupees: number; bigCredits: number; voidedCredits: number };
  /** Distinct ids (label rows' ids included; not the other or laxmi row) with at least one counted credit. */
  idsWithCredits: number;
}

/** Lower case, spaces dropped, QR suffix after '&' dropped. */
export function normUpi(v: unknown): string {
  return String(v ?? '').trim().toLowerCase().replace(/\s+/g, '').split('&')[0];
}

/** "****" + last 4 of the local part + "@handle" (no handle: just the 4). Never more of the id. */
export function maskUpi(v: unknown): string {
  const n = normUpi(v);
  const at = n.indexOf('@');
  const local = at >= 0 ? n.slice(0, at) : n;
  const handle = at >= 0 ? n.slice(at) : '';
  return `****${local.slice(-4)}${handle}`;
}

/** Row key of a normalised id (null = the other row). Stable across refreshes and windows; not reversible to the id. */
export function upiRowKey(id: string | null): string {
  return id === null ? UPI_OTHER_KEY : `u${createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
}
export const UPI_OTHER_KEY = 'other';
/** "UPI not shown": no payee id read and no rule placed the credit. */
export const UPI_NOUPI_KEY = 'noupi';
export const UPI_LAXMI_KEY = 'laxmi';
/** Row key of a label row: 'l' + the label (labels are 1-8 upper-case letters or digits). */
export const upiLabelKey = (label: string): string => `l${label}`;
export const UPI_ROW_KEY = /^(other|noupi|laxmi|u[0-9a-f]{12}|l[A-Z0-9]{1,8})$/;

const compact = (s: string) => s.replace(/[^a-z0-9]/g, '');

/** Levenshtein distance, early exit once every cell of a row exceeds `max`. */
function editsWithin(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]);
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

export interface KnownUpi {
  /** Normalised id. */
  id: string;
  local: string;
}

/** Our configured ids: every "@" string of the upi-ids doc(s) and each client's qrId / gpayId, normalised, deduped. */
export function knownUpiIds(upiDocs: Array<Record<string, unknown>>, clients: UpiClientRow[]): KnownUpi[] {
  const out = new Map<string, KnownUpi>();
  const add = (v: unknown) => {
    if (typeof v !== 'string' || !v.includes('@')) return;
    const id = normUpi(v);
    if (!id.includes('@') || out.has(id)) return;
    out.set(id, { id, local: compact(id.split('@')[0]) });
  };
  for (const d of upiDocs) for (const [k, v] of Object.entries(d || {})) if (k !== '_id') (Array.isArray(v) ? v : [v]).forEach(add);
  for (const c of clients) { add(c.qrId); add(c.gpayId); }
  return [...out.values()];
}

/** Characters apps print to hide part of an id ("bharatpe.******3302", "******3302", "paytmqr••••0101…"). */
const MASK_CHAR = /[*•·●]/;

/**
 * A receipt id printed masked (a run of '*', '•', '·', of 2+ dots, or '…' hides a run of characters): the one
 * known id whose local part the visible characters fit, in order, with UPI_MIN_PIECE+ letters or digits visible.
 * undefined = not masked (the next rule decides); null = masked but no unique fit.
 */
function maskedMatch(local: string, known: KnownUpi[]): string | null | undefined {
  if (!MASK_CHAR.test(local) && !/\.\.|…/.test(local)) return undefined;
  if (compact(local).length < UPI_MIN_PIECE) return null;
  let re = '';
  for (const m of local.matchAll(/([*•·●]+)|(\.{2,}|…+)|(\.)|([^*•·●.…]+)/g)) {
    // Apps print a fixed-width mask ("******3302" for a 19-character id), so a run hides one or more characters.
    if (m[1]) re += '.+';
    else if (m[2]) re += '.*'; // a cut ("…0101rgcf…", "sx4o...") may hide nothing
    else if (m[3]) re += '.';
    else re += m[4].replace(/[\\^$+?()[\]{}|-]/g, '\\$&');
  }
  const rx = new RegExp(`^${re}$`);
  const hits = known.filter((k) => rx.test(k.id.split('@')[0]));
  return hits.length === 1 ? hits[0].id : null;
}

/** The one known id a receipt id stands for, or null (no id read, or no unique match). */
export function matchUpi(read: unknown, known: KnownUpi[]): string | null {
  const n = normUpi(read);
  if (!n) return null;
  if (known.some((k) => k.id === n)) return n;
  const masked = maskedMatch(n.split('@')[0], known);
  if (masked !== undefined) return masked;
  // Cut ids end in "..." / "…"; the handle may be cut, misread or missing, so only the local part decides.
  const local = compact(n.split('@')[0].replace(/(\.\.\.|…).*$/, ''));
  if (local.length >= UPI_MIN_PIECE) {
    const hits = known.filter((k) => k.local.includes(local));
    if (hits.length === 1) return hits[0].id;
    if (hits.length > 1) return null;
  }
  if (local.length >= UPI_MIN_EDIT_LEN) {
    let best = UPI_MAX_EDITS + 1;
    let hit: KnownUpi[] = [];
    for (const k of known) {
      const d = editsWithin(local, k.local, UPI_MAX_EDITS);
      if (d < best) { best = d; hit = [k]; } else if (d === best) hit.push(k);
    }
    if (best <= UPI_MAX_EDITS && hit.length === 1) return hit[0].id;
  }
  return null;
}

/** upi-ids doc keys that hold a main QR id ("qrId", "qrId1", …). */
const MAIN_QR_KEY = /^qrid\d*$/i;

/** Main QR ids, normalised: every client's qrId now and every qrId* value of the upi-ids doc(s). Only these get a tag. */
export function mainQrIds(upiDocs: Array<Record<string, unknown>>, clients: UpiClientRow[]): Set<string> {
  const out = new Set<string>();
  const add = (v: unknown) => { if (typeof v === 'string' && v.includes('@')) out.add(normUpi(v)); };
  for (const d of upiDocs) for (const [k, v] of Object.entries(d || {})) if (MAIN_QR_KEY.test(k)) (Array.isArray(v) ? v : [v]).forEach(add);
  for (const c of clients) add(c.qrId);
  return out;
}

/** Initials of the banking name in a payee name read ("Mrs RAVVA LAKSHMI" → "RL"), or null. */
export function bankingTag(name: unknown): string | null {
  const lower = String(name ?? '').toLowerCase().replace(/\s+/g, '');
  const n = storeForm(compact(lower));
  if (!n) return null;
  const hit = NAME_FORMS.find((f) => f.forms.some((form) => n.includes(form)))?.tag;
  if (hit) return hit;
  // Seen cut-off form (tg-aut paid-to-us.ts SEEN_CUT_OFF_NAMES): counts only right before "..." / "…".
  return /ravvalaksh(\.\.\.|…)/.test(lower) ? 'RL' : null;
}

/**
 * Label suggestion of each known id: the one banking name read on its matched receipts, when every name read agrees
 * and it was read `minReads`+ times. The rules use idNamesOf, not this.
 */
export function accountsOfIds(proofs: UpiProofRow[], known: KnownUpi[], minReads = UPI_ACCOUNT_MIN_READS): Map<string, string> {
  const reads = new Map<string, Map<string, number>>();
  for (const r of proofs) {
    const tag = bankingTag(r.payeeName);
    if (!tag) continue;
    const id = matchUpi(r.payeeUpiId, known);
    if (id === null) continue;
    const m = reads.get(id) ?? new Map<string, number>();
    m.set(tag, (m.get(tag) ?? 0) + 1);
    reads.set(id, m);
  }
  const out = new Map<string, string>();
  for (const [id, m] of reads) {
    const [only] = [...m.entries()];
    if (m.size === 1 && only[1] >= minReads) out.set(id, only[0]);
  }
  return out;
}

/** A receipt of the loaded window as the rules see it: time (servedAt, else createdAt; NaN unknown), id of ours read
 *  (null none), banking tag read (null none), chat and client. */
export interface UpiSeenReceipt { t: number; id: string | null; tag: string | null; chat: string; client: string }

const timeOf = (r: UpiProofRow): number => {
  const t = Date.parse(String(r.servedAt ?? r.createdAt ?? ''));
  return Number.isFinite(t) ? t : NaN;
};

export function seenReceipts(proofs: UpiProofRow[], known: KnownUpi[]): UpiSeenReceipt[] {
  return proofs.map((r) => ({ t: timeOf(r), id: matchUpi(r.payeeUpiId, known), tag: bankingTag(r.payeeName), chat: String(r.chatId ?? ''), client: String(r.clientId ?? '') }));
}

/**
 * Names of each id: its configured tags, else the majority name read on its matched receipts (UPI_ACCOUNT_MIN_READS+
 * reads of it and UPI_NAME_MIN_SHARE+ of all its reads). Ids with neither have no name.
 */
export function idNamesOf(seen: UpiSeenReceipt[], configured: Map<string, Set<string>>): Map<string, Set<string>> {
  const reads = new Map<string, Map<string, number>>();
  for (const x of seen) {
    if (!x.id || !x.tag) continue;
    const m = reads.get(x.id) ?? new Map<string, number>();
    m.set(x.tag, (m.get(x.tag) ?? 0) + 1);
    reads.set(x.id, m);
  }
  const out = new Map<string, Set<string>>(configured);
  for (const [id, m] of reads) {
    if (out.has(id)) continue;
    const total = [...m.values()].reduce((s, n) => s + n, 0);
    const [tag, n] = [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    if (n >= UPI_ACCOUNT_MIN_READS && n / total >= UPI_NAME_MIN_SHARE) out.set(id, new Set([tag]));
  }
  return out;
}

/** Rule context of one fold: the window's id-matched receipts by client and by chat, id names, configured ids. */
export interface UpiRuleContext {
  names: Map<string, Set<string>>;
  configured: Map<string, Set<string>>;
  byClient: Map<string, UpiSeenReceipt[]>;
  byChat: Map<string, UpiSeenReceipt[]>;
  clients: Map<string, UpiClientRow>;
  since: Map<string, number>;
}

export function upiRuleContext(seen: UpiSeenReceipt[], configured: Map<string, Set<string>>, clients: UpiClientRow[], since: Map<string, number> = new Map()): UpiRuleContext {
  const byClient = new Map<string, UpiSeenReceipt[]>();
  const byChat = new Map<string, UpiSeenReceipt[]>();
  const push = (m: Map<string, UpiSeenReceipt[]>, k: string, x: UpiSeenReceipt) => { const a = m.get(k); if (a) a.push(x); else m.set(k, [x]); };
  for (const x of seen) {
    if (!x.id) continue;
    if (x.client) push(byClient, x.client, x);
    if (x.chat) push(byChat, x.chat, x);
  }
  const byId = new Map<string, UpiClientRow>();
  for (const c of clients) if (c.clientId) byId.set(c.clientId, c);
  return { names: idNamesOf(seen, configured), configured, byClient, byChat, clients: byId, since };
}

/** The client's QR at time t: the id most read on its own id-matched receipts within UPI_CLIENT_INFER_MS (ties: the
 *  nearest read, then the id). null when it has none there or t is unknown. */
export function clientQrAt(ctx: UpiRuleContext, client: string, t: number): string | null {
  if (!Number.isFinite(t)) return null;
  const hits = new Map<string, { n: number; near: number }>();
  for (const x of ctx.byClient.get(client) ?? []) {
    const dt = Math.abs(x.t - t);
    if (!(dt <= UPI_CLIENT_INFER_MS)) continue;
    const h = hits.get(x.id!) ?? { n: 0, near: Infinity };
    h.n++;
    h.near = Math.min(h.near, dt);
    hits.set(x.id!, h);
  }
  return [...hits.entries()].sort((a, b) => b[1].n - a[1].n || a[1].near - b[1].near || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
}

const idOf = (v: unknown): string | null => (typeof v === 'string' && v.includes('@') ? normUpi(v) : null);

/**
 * The id and rule of a credit whose payee id is not ours (header: Rules), from its banking tag, client, chat and time.
 * null = no rule placed it.
 */
export function ruleMatchedId(ctx: UpiRuleContext, tag: string, client: string, chat: string, t: number): { id: string; rule: Exclude<UpiRule, 'id'> } | null {
  const carries = (id: string | null): id is string => id !== null && (ctx.names.get(id)?.has(tag) ?? false) && !(t < (ctx.since.get(id) ?? -Infinity));
  const c = ctx.clients.get(client);
  const qr = idOf(c?.qrId);
  // The current QR has a known start and the credit is after it: the receipts of the day before still show the old QR.
  if (qr !== null && t >= (ctx.since.get(qr) ?? Infinity) && carries(qr)) return { id: qr, rule: 'qr' };
  const inferred = clientQrAt(ctx, client, t);
  if (carries(inferred)) return { id: inferred, rule: 'qr' };
  if (carries(qr)) return { id: qr, rule: 'qr' };
  const gpay = idOf(c?.gpayId);
  if (carries(gpay)) return { id: gpay, rule: 'gpay' };
  if (Number.isFinite(t)) {
    let best: UpiSeenReceipt | null = null;
    for (const x of ctx.byChat.get(chat) ?? []) if (x.tag === tag && x.t < t && (!best || x.t > best.t)) best = x;
    if (best) return { id: best.id!, rule: 'chat' };
  }
  // The one id carrying the name, and its names are configured (a learned name alone never decides).
  const onName = [...ctx.names.entries()].filter(([, s]) => s.has(tag)).map(([id]) => id);
  if (onName.length === 1 && carries(onName[0]) && ctx.configured.get(onName[0])?.has(tag)) return { id: onName[0], rule: 'configured' };
  return null;
}

/** One credit row of upiPaymentRowsSql (payment_event_owner + proof_id; voided rows flagged). */
export interface UpiLedgerRow {
  client_id?: string | null;
  ts: Date | string;
  chat_id: string;
  amount: number | string;
  proof_id?: string | null;
  owner_amount?: number | string | null;
  cheat_flagged?: boolean | null;
  voided?: boolean | null;
}

/** The proofId a paymentProofs row is linked by (stored proofId; else clientId-chatId-telegramMsgId, CMS proofIdOf). */
export function proofKeyOf(p: UpiProofRow): string | null {
  if (typeof p.proofId === 'string' && p.proofId) return p.proofId;
  if (p.clientId && p.chatId && p.telegramMsgId) return `${p.clientId}-${String(p.chatId)}-${p.telegramMsgId}`;
  return null;
}

/**
 * The fold input from the ledger rows: one UpiProofRow per non-voided credit row, amount = the row's amount, chat and
 * client from the row, the payee read (and drill-down fields) from its paymentProofs row by proof id. fakeChats = chats
 * whose rows are fake-marked (cheat_flagged), the card's rule. `unmatched` = counted credits (not fake, under ₹1,000)
 * with no proof found: they land on the other row.
 */
export function upiRowsFromLedger(rows: UpiLedgerRow[], proofs: UpiProofRow[]): {
  proofs: UpiProofRow[];
  fakeChats: Set<string>;
  voidedCredits: number;
  unmatched: { rupees: number; credits: number };
} {
  const byKey = new Map<string, UpiProofRow>();
  for (const p of proofs) {
    const k = proofKeyOf(p);
    if (k && !byKey.has(k)) byKey.set(k, p);
  }
  const out: UpiProofRow[] = [];
  const fakeChats = new Set<string>();
  const unmatched = { rupees: 0, credits: 0 };
  let voidedCredits = 0;
  for (const r of rows) {
    if (r.voided === true) { voidedCredits++; continue; }
    const amount = Number(r.amount);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const chat = String(r.chat_id ?? '');
    if (r.cheat_flagged === true) fakeChats.add(chat);
    const proof = r.proof_id ? byKey.get(r.proof_id) : undefined;
    if (!proof && r.cheat_flagged !== true && amount < UPI_BIG_CREDIT) { unmatched.rupees += amount; unmatched.credits++; }
    out.push({
      payeeUpiId: proof?.payeeUpiId ?? null,
      payeeName: proof?.payeeName ?? null,
      proofId: r.proof_id ?? null,
      profile: proof?.profile ?? null,
      telegramMsgId: proof?.telegramMsgId ?? null,
      createdAt: proof?.createdAt ?? null,
      verdict: proof?.verdict ?? null,
      chatId: chat,
      clientId: r.client_id ?? proof?.clientId ?? undefined,
      creditAmount: amount,
      amount,
      servedAt: proof?.servedAt ?? r.ts,
      uncredited: null,
    });
  }
  return { proofs: out, fakeChats, voidedCredits, unmatched };
}

export function creditOf(r: UpiProofRow): number {
  const v = Number(r.creditAmount ?? r.amount ?? 0);
  return Number.isFinite(v) ? v : 0;
}

interface Acc { rupees: number; credits: number; nameRupees: number; nameCredits: number; payers: Set<string>; tags: Map<string, number>; rules: UpiRuleSums }
const newAcc = (): Acc => ({ rupees: 0, credits: 0, nameRupees: 0, nameCredits: 0, payers: new Set<string>(), tags: new Map<string, number>(), rules: newRuleSums() });
const addRules = (into: UpiRuleSums, from: UpiRuleSums) => { for (const k of UPI_RULES) { into[k].rupees += from[k].rupees; into[k].credits += from[k].credits; } };

/**
 * Folds credited proof rows into one row per id. Every id that is some client's qrId now is listed even at ₹0
 * (it shows where clients point); gpay / listed ids only when they took a credit. Sorted by ₹ desc, the other
 * row last.
 */
export interface UpiFoldInput {
  proofs: UpiProofRow[];
  /** Receipts the id accounts are read from (the last 7 days); default `proofs`. */
  accountProofs?: UpiProofRow[];
  fakeChats: Set<string>;
  upiDocs: Array<Record<string, unknown>>;
  clients: UpiClientRow[];
  /** upi-labels rows ({ upiId, label, names? }); none = no label rows and no configured names. */
  labels?: UpiLabelRow[];
}

export function foldUpiRevenue(input: UpiFoldInput): UpiRevenueFold {
  return foldUpiRevenueWithCredits(input).fold;
}

/** One counted credit and the row it went to (internal; the drill-down maps it to UpiRevenueItem). */
export interface UpiCountedCredit {
  /** Key of the id row (or 'other' / 'noupi' / 'laxmi'). */
  key: string;
  /** Key of the top-level row it is shown under: the label row of its id, else `key`. */
  row: string;
  proof: UpiProofRow;
  rupees: number;
  /** 'id' = the payee id read matched one of ours; 'name' = put on the id by the banking name read; 'none' = other row. */
  match: 'id' | 'name' | 'none';
  /** The rule that placed it on an id; null on the other, noupi and laxmi rows. */
  rule: UpiRule | null;
  /** The payee id read is one of ours (matchUpi), whatever row the credit went to (Laxmi rows included). */
  idOurs: boolean;
}

/** The fold plus every credit it counted, each with its row key: the credits of a row sum to its ₹ and count. */
export function foldUpiRevenueWithCredits(input: UpiFoldInput): { fold: UpiRevenueFold; credits: UpiCountedCredit[] } {
  const known = knownUpiIds(input.upiDocs, input.clients);
  const qrOf = new Map<string, string[]>();
  const gpayOf = new Map<string, string[]>();
  for (const c of input.clients) {
    if (!c.clientId) continue;
    for (const [field, map] of [['qrId', qrOf], ['gpayId', gpayOf]] as const) {
      const v = c[field];
      if (typeof v !== 'string' || !v.includes('@')) continue;
      const id = normUpi(v);
      map.set(id, [...(map.get(id) ?? []), c.clientId]);
    }
  }
  const mainQr = mainQrIds(input.upiDocs, input.clients);
  const suggestions = accountsOfIds(input.accountProofs ?? input.proofs, known, 1);
  const labelOf = labelsOfIds(input.labels);
  const ctx = upiRuleContext(seenReceipts(input.accountProofs ?? input.proofs, known), namesOfIds(input.labels), input.clients, sinceOfIds(input.labels));
  const nameMatched = { rupees: 0, credits: 0 };
  const byRule = newRuleSums();
  const excluded = { fakeRupees: 0, fakeCredits: 0, bigRupees: 0, bigCredits: 0, voidedCredits: 0 };
  const acc = new Map<string | null, Acc>();
  const laxmi = newAcc();
  const noUpi = newAcc();
  const counted: UpiCountedCredit[] = [];
  const allPayers = new Set<string>();
  let rupees = 0;
  let credits = 0;
  for (const r of input.proofs) {
    if (r.uncredited?.state === 'done') { excluded.voidedCredits++; continue; }
    const amt = creditOf(r);
    const chat = String(r.chatId ?? '');
    if (input.fakeChats.has(chat)) { excluded.fakeRupees += amt; excluded.fakeCredits++; continue; }
    if (amt >= UPI_BIG_CREDIT) { excluded.bigRupees += amt; excluded.bigCredits++; continue; }
    allPayers.add(chat);
    rupees += amt;
    credits++;
    const ourId = matchUpi(r.payeeUpiId, known);
    if (isLaxmiName(r.payeeName)) {
      laxmi.rupees += amt;
      laxmi.credits++;
      laxmi.payers.add(chat);
      counted.push({ key: UPI_LAXMI_KEY, row: UPI_LAXMI_KEY, proof: r, rupees: amt, match: 'none', rule: null, idOurs: ourId !== null });
      continue;
    }
    const tag = bankingTag(r.payeeName);
    const placed = ourId !== null
      ? { id: ourId, rule: 'id' as UpiRule }
      : tag !== null ? ruleMatchedId(ctx, tag, String(r.clientId ?? ''), chat, timeOf(r)) : null;
    if (!placed && !normUpi(r.payeeUpiId)) {
      // "UPI not shown": no id read and no rule placed it.
      noUpi.rupees += amt;
      noUpi.credits++;
      noUpi.payers.add(chat);
      counted.push({ key: UPI_NOUPI_KEY, row: UPI_NOUPI_KEY, proof: r, rupees: amt, match: 'none', rule: null, idOurs: false });
      continue;
    }
    const key = placed?.id ?? null;
    const a = acc.get(key) ?? newAcc();
    a.rupees += amt;
    a.credits++;
    if (placed) {
      a.rules[placed.rule].rupees += amt;
      a.rules[placed.rule].credits++;
      byRule[placed.rule].rupees += amt;
      byRule[placed.rule].credits++;
      if (placed.rule !== 'id') { a.nameRupees += amt; a.nameCredits++; nameMatched.rupees += amt; nameMatched.credits++; }
    }
    a.payers.add(chat);
    if (tag) a.tags.set(tag, (a.tags.get(tag) ?? 0) + 1);
    acc.set(key, a);
    const label = key === null ? undefined : labelOf.get(key);
    counted.push({ key: upiRowKey(key), row: label ? upiLabelKey(label) : upiRowKey(key), proof: r, rupees: amt, match: !placed ? 'none' : placed.rule === 'id' ? 'id' : 'name', rule: placed?.rule ?? null, idOurs: ourId !== null });
  }
  for (const id of qrOf.keys()) if (!acc.has(id)) acc.set(id, newAcc());
  const share = (v: number) => (rupees > 0 ? Math.round((v / rupees) * 10_000) / 10_000 : 0);
  const rows: UpiRevenueRow[] = [...acc.entries()].map(([id, a]) => {
    const tag = [...a.tags.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0]?.[0] ?? null;
    return {
      key: upiRowKey(id),
      id: id === null ? null : maskUpi(id),
      kind: id === null ? 'other' : qrOf.has(id) ? 'qr' : gpayOf.has(id) ? 'gpay' : 'listed',
      ...(id === null ? { reason: 'foreign' as const } : {}),
      byRule: a.rules,
      tag: id !== null && mainQr.has(id) ? tag : null,
      label: id === null ? null : labelOf.get(id) ?? null,
      suggestedLabel: id === null || labelOf.has(id) ? null : suggestions.get(id) ?? null,
      rupees: a.rupees,
      payers: a.payers.size,
      credits: a.credits,
      nameRupees: a.nameRupees,
      nameCredits: a.nameCredits,
      share: share(a.rupees),
      qrClients: id === null ? [] : [...(qrOf.get(id) ?? [])].sort(),
      gpayClients: id === null ? [] : [...(gpayOf.get(id) ?? [])].sort(),
    };
  });
  // Two ids with the same last 4 and handle ("lakshmistores@airtel", "stores@airtel") stay apart: the local-part length is added.
  const byMask = new Map<string, number>();
  for (const r of rows) if (r.id) byMask.set(r.id, (byMask.get(r.id) ?? 0) + 1);
  for (const [i, [id]] of [...acc.entries()].entries()) {
    const r = rows[i];
    if (id !== null && r.id && (byMask.get(r.id) ?? 0) > 1) r.id = `${r.id} (${id.split('@')[0].length} ch)`;
  }
  const idsWithCredits = rows.filter((r) => r.kind !== 'other' && r.credits > 0).length;
  // Rows of one label collapse into one row; payers are distinct chats over all its ids.
  const ids = [...acc.keys()];
  const byLabel = new Map<string, { subs: UpiRevenueRow[]; payers: Set<string> }>();
  const top: UpiRevenueRow[] = [];
  rows.forEach((r, i) => {
    if (!r.label) { top.push(r); return; }
    const g = byLabel.get(r.label) ?? { subs: [], payers: new Set<string>() };
    g.subs.push(r);
    acc.get(ids[i])!.payers.forEach((c) => g.payers.add(c));
    byLabel.set(r.label, g);
  });
  const byRs = (x: UpiRevenueRow, y: UpiRevenueRow) => y.rupees - x.rupees || y.credits - x.credits || String(x.id).localeCompare(String(y.id));
  for (const [label, g] of byLabel) {
    const sum = (f: (r: UpiRevenueRow) => number) => g.subs.reduce((s, r) => s + f(r), 0);
    const rs = sum((r) => r.rupees);
    const union = (f: (r: UpiRevenueRow) => string[]) => [...new Set(g.subs.flatMap(f))].sort();
    const rules = newRuleSums();
    for (const r of g.subs) if (r.byRule) addRules(rules, r.byRule);
    top.push({
      key: upiLabelKey(label), id: null, kind: 'label', byRule: rules, tag: label, label, suggestedLabel: null,
      rupees: rs, payers: g.payers.size, credits: sum((r) => r.credits), nameRupees: sum((r) => r.nameRupees), nameCredits: sum((r) => r.nameCredits),
      share: share(rs), qrClients: union((r) => r.qrClients), gpayClients: union((r) => r.gpayClients), upis: [...g.subs].sort(byRs),
    });
  }
  if (laxmi.credits > 0) {
    top.push({
      key: UPI_LAXMI_KEY, id: null, kind: 'laxmi', byRule: newRuleSums(), tag: null, label: null, suggestedLabel: null, rupees: laxmi.rupees, payers: laxmi.payers.size,
      credits: laxmi.credits, nameRupees: 0, nameCredits: 0, share: share(laxmi.rupees), qrClients: [], gpayClients: [],
    });
  }
  if (noUpi.credits > 0) {
    top.push({
      key: UPI_NOUPI_KEY, id: null, kind: 'other', reason: 'no_upi', byRule: newRuleSums(), tag: null, label: null, suggestedLabel: null, rupees: noUpi.rupees,
      payers: noUpi.payers.size, credits: noUpi.credits, nameRupees: 0, nameCredits: 0, share: share(noUpi.rupees), qrClients: [], gpayClients: [],
    });
  }
  // Laxmi, then other (foreign id), then "UPI not shown" last.
  const tail = (r: UpiRevenueRow) => (r.reason === 'no_upi' ? 3 : r.kind === 'other' ? 2 : r.kind === 'laxmi' ? 1 : 0);
  top.sort((x, y) => tail(x) - tail(y) || byRs(x, y));
  const fold: UpiRevenueFold = {
    rows: top,
    total: { rupees, payers: allPayers.size, credits },
    nameMatched,
    byRule,
    excluded,
    idsWithCredits,
  };
  return { fold, credits: counted };
}

/** One credit of a row, as GET /monitor/upi-revenue/items sends it. Ids masked; no payee name, no image or ocr. */
export interface UpiRevenueItem {
  proofId: string | null;
  clientId: string;
  chatId: string;
  profile: string | null;
  telegramMsgId: number | null;
  /** ISO times; servedAt is when the credit was given. */
  servedAt: string | null;
  createdAt: string | null;
  /** The credited ₹ this row counts (creditAmount, else amount). */
  rupees: number;
  match: 'id' | 'name' | 'none';
  /** The rule that placed it (header: Rules); null on the other, noupi and laxmi rows. */
  rule: UpiRule | null;
  /** The payee id read, masked ("****3302@fbpe"); null when none was read. */
  payeeUpi: string | null;
  /** Initials of our banking name read (RL, GC…); null when none of ours was read. */
  payeeTag: string | null;
  /** A payee name was read at all (ours or not). The name itself is never sent. */
  payeeNameRead: boolean;
  /** The payee id read is one of ours. On a Laxmi-row item it shows the id is ours too. */
  payeeIdOurs: boolean;
  /** Row from before tg-aut wrote verdicts (no archived screenshot). */
  legacy: boolean;
  /** clients.repl of the proof's client (serves the screenshot); null when unknown. */
  clientHost: string | null;
  /** userData username of the chat (filled by the service); null when none. */
  username: string | null;
}

const iso = (v: unknown): string | null => {
  if (v === null || v === undefined || v === '') return null;
  const t = new Date(v as string).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** The credits of one row (by key: a top-level row, or an id row inside a label row), newest credit first. Their rupees
 *  sum to the row's ₹ and their count to its credits. */
export function upiRowItems(credits: UpiCountedCredit[], key: string, hosts: Map<string, string> = new Map()): UpiRevenueItem[] {
  return credits
    .filter((c) => c.key === key || c.row === key)
    .map(({ proof: r, rupees, match, rule, idOurs }) => {
      const read = normUpi(r.payeeUpiId);
      const tel = Number(r.telegramMsgId);
      return {
        proofId: typeof r.proofId === 'string' && r.proofId ? r.proofId : null,
        clientId: String(r.clientId ?? ''),
        chatId: String(r.chatId ?? ''),
        profile: typeof r.profile === 'string' && r.profile ? r.profile : null,
        telegramMsgId: Number.isInteger(tel) && tel > 0 ? tel : null,
        servedAt: iso(r.servedAt),
        createdAt: iso(r.createdAt),
        rupees,
        match,
        rule,
        payeeUpi: read ? maskUpi(read) : null,
        payeeTag: bankingTag(r.payeeName),
        payeeNameRead: String(r.payeeName ?? '').trim() !== '',
        payeeIdOurs: idOurs,
        legacy: !(typeof r.verdict?.outcome === 'string' && r.verdict.outcome),
        clientHost: hosts.get(String(r.clientId ?? '')) ?? null,
        username: null,
      };
    })
    .sort((a, b) => (Date.parse(b.servedAt ?? '') || 0) - (Date.parse(a.servedAt ?? '') || 0) || String(a.proofId).localeCompare(String(b.proofId)));
}
