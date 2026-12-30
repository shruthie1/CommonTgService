import { istDate } from '../monitor/monitor-time';
import { maskUpi, normUpi } from '../monitor/monitor-upi';
import { ClientQr, MoveReason, QrChange, UpiAccount, UpiAccountId } from './upi-accounts.types';

/** Pure decisions of the UPI accounts feature. No I/O, no clock: `now` is passed in. */

export const sameId = (a: unknown, b: unknown): boolean => !!a && !!b && normUpi(a) === normUpi(b);
export const maskId = (v: unknown): string => maskUpi(v);
export const todayIst = (now: number): string => istDate(now);

const accountOn = (a: UpiAccount, today: string) => a.status === 'active' && a.limitHitOn !== today;

export function idReady(id: UpiAccountId, now: number): boolean {
  const t = new Date(id.readyAt ?? id.addedAt).getTime();
  return Number.isFinite(t) && t <= now;
}

export function idUsable(a: UpiAccount, id: UpiAccountId, now: number): boolean {
  return accountOn(a, todayIst(now)) && id.status === 'active' && idReady(id, now) && !!id.upiId;
}

/** Why a client is not on its home id. A not-ready new id has no reason of its own: it reads as id_blocked. */
export function awayReason(a: UpiAccount, id: UpiAccountId, now: number): MoveReason {
  if (a.status !== 'active') return 'account_off';
  if (a.limitHitOn === todayIst(now)) return 'daily_limit';
  return 'id_blocked';
}

export function homeOf(accounts: UpiAccount[], clientId: string): { account: UpiAccount; id: UpiAccountId } | null {
  for (const account of accounts) for (const id of account.ids) if (id.homeClients.includes(clientId)) return { account, id };
  return null;
}

/**
 * Where each client's QR should point (design "Decision"). Clients in id order; each decision updates the running
 * client counts, so several moved clients spread over the fallbacks.
 * 1 home usable -> home; 2 current qrId usable -> stay; 3 fewest-clients usable id of the home account;
 * 4 fewest-clients usable id of an account WITHOUT a dailyLimit; 5 nothing usable -> no change + warning.
 * Clients with no home are never touched. Never yields an empty or unknown target.
 */
export function desiredQr(accounts: UpiAccount[], clients: ClientQr[], now: number): { changes: QrChange[]; warnings: string[] } {
  const changes: QrChange[] = [];
  const warnings: string[] = [];
  const all: Array<{ account: UpiAccount; id: UpiAccountId; order: number }> = [];
  for (const account of accounts) for (const id of account.ids) all.push({ account, id, order: all.length });
  const count = new Map<string, number>();
  for (const c of clients) if (c.qrId) count.set(normUpi(c.qrId), (count.get(normUpi(c.qrId)) ?? 0) + 1);
  const clientsOf = (id: UpiAccountId) => count.get(normUpi(id.upiId)) ?? 0;
  const pick = (cands: typeof all) => [...cands].sort((x, y) => clientsOf(x.id) - clientsOf(y.id) || x.order - y.order)[0] ?? null;

  for (const c of [...clients].sort((x, y) => x.clientId.localeCompare(y.clientId))) {
    const home = homeOf(accounts, c.clientId);
    const current = c.qrId ? all.find((e) => sameId(e.id.upiId, c.qrId)) ?? null : null;
    if (!home) {
      // Not managed: never moved. Say so when it sits on one of our ids that cannot take payments now.
      if (current && !idUsable(current.account, current.id, now)) {
        warnings.push(`${c.clientId} has no home id and its QR ${maskId(current.id.upiId)} (${current.account.code}) is not usable: set a home`);
      }
      continue;
    }
    let to: UpiAccountId | null = null;
    let reason: MoveReason;
    if (idUsable(home.account, home.id, now)) {
      to = home.id;
      reason = 'home';
    } else {
      reason = awayReason(home.account, home.id, now);
      if (current && idUsable(current.account, current.id, now)) continue;
      const usable = all.filter((e) => idUsable(e.account, e.id, now));
      to = pick(usable.filter((e) => e.account === home.account))?.id
        ?? pick(usable.filter((e) => e.account.dailyLimit === null || e.account.dailyLimit === undefined))?.id
        ?? null;
      if (!to) {
        warnings.push(`no usable UPI id for ${c.clientId} (home ${maskId(home.id.upiId)} of ${home.account.code}: ${reason})`);
        continue;
      }
    }
    if (sameId(to.upiId, c.qrId)) continue;
    changes.push({ clientId: c.clientId, from: c.qrId ?? null, to: to.upiId, reason });
    if (c.qrId) count.set(normUpi(c.qrId), Math.max(0, (count.get(normUpi(c.qrId)) ?? 1) - 1));
    count.set(normUpi(to.upiId), clientsOf(to) + 1);
  }
  return { changes, warnings };
}

/**
 * Suggested homes for one account (GET /upi-accounts/:code/split): its home clients over its active ids, largest
 * 7-day money first onto the id with the lowest running total (then list order). Returns the projected ₹ per id.
 */
export function splitSuggestion(account: UpiAccount, rupees7dByClient: Record<string, number>): { homes: Record<string, string>; rupees7d: Record<string, number> } {
  const ids = account.ids.filter((i) => i.status === 'active');
  const homes: Record<string, string> = {};
  const rupees7d: Record<string, number> = {};
  for (const id of ids) rupees7d[id.upiId] = 0;
  if (!ids.length) return { homes, rupees7d };
  const clients = [...new Set(account.ids.flatMap((i) => i.homeClients))]
    .sort((x, y) => (rupees7dByClient[y] ?? 0) - (rupees7dByClient[x] ?? 0) || x.localeCompare(y));
  const load = new Map<string, number>(ids.map((i) => [i.upiId, 0]));
  const n = new Map<string, number>(ids.map((i) => [i.upiId, 0]));
  for (const clientId of clients) {
    const target = [...ids].sort((x, y) => load.get(x.upiId)! - load.get(y.upiId)! || n.get(x.upiId)! - n.get(y.upiId)!)[0];
    homes[clientId] = target.upiId;
    load.set(target.upiId, load.get(target.upiId)! + (rupees7dByClient[clientId] ?? 0));
    n.set(target.upiId, n.get(target.upiId)! + 1);
  }
  for (const [k, v] of load) rupees7d[k] = v;
  return { homes, rupees7d };
}
