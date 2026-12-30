import { UpiAccount, UpiAccountId } from '../upi-accounts.types';

/** Pinned clock: 2026-12-30 10:00 IST. Made-up UPI ids only. */
export const NOW = Date.parse('2026-12-30T10:00:00.000+05:30');
export const TODAY = '2026-12-30';
export const NEXT_DAY = Date.parse('2026-12-31T00:05:00.000+05:30');
const OLD = new Date(NOW - 86_400_000);

export function id(upiId: string, homeClients: string[] = [], extra: Partial<UpiAccountId> = {}): UpiAccountId {
  return { upiId, status: 'active', addedAt: OLD, readyAt: OLD, homeClients, ...extra };
}

export function account(code: string, ids: UpiAccountId[], extra: Partial<UpiAccount> = {}): UpiAccount {
  return { code, name: `${code} name`, provider: 'paytm', status: 'active', dailyLimit: null, limitHitOn: null, ids, updatedAt: OLD, createdAt: OLD, ...extra };
}
