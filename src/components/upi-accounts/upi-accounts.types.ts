/**
 * UPI accounts (design: tg scratchpad upi/DESIGN.md, 2026-12-30). Accounts own 1..n UPI ids; clients have a home id;
 * clients.qrId stays the live truth every consumer reads. Both collections are new and CMS owned.
 */

export const UPI_ACCOUNTS_COLLECTION = 'upiAccounts';
export const UPI_QR_MOVES_COLLECTION = 'upiQrMoves';

export const ACCOUNT_STATUSES = ['active', 'inactive', 'blocked'] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];
export const ID_STATUSES = ['active', 'blocked', 'retired'] as const;
export type IdStatus = (typeof ID_STATUSES)[number];
export const PROVIDERS = ['paytm', 'bharatpe'] as const;
export type Provider = (typeof PROVIDERS)[number];
export type MoveReason = 'home' | 'id_blocked' | 'account_off' | 'daily_limit' | 'manual';

/**
 * Account code. Capped at 8 characters (design said 10) because the code is also the upi-labels label, and the
 * monitor ignores labels longer than 8 (monitor-upi.ts UPI_LABEL).
 */
export const ACCOUNT_CODE = /^[A-Z][A-Z0-9]{1,7}$/;
/** A UPI id: local part @ handle. */
export const UPI_ID_SHAPE = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,64}$/;
/** Flat keys of the upi-ids doc that must never be written (payment-local reads them by name). */
export const RESERVED_UPI_KEYS = new Set(['phonepe', 'paytm', 'gpay', 'others']);

/** A new id is usable this long after it was added (tg-aut refreshes /upi-ids every 15 min, CMS caches 5 min). */
export const READY_WAIT_MS = 30 * 60_000;
/** Share of dailyLimit at which an account stops taking clients for the rest of the IST day. */
export const LIMIT_SWITCH_SHARE = 0.8;
/** Push failures of one move before one notice is sent (retries go on). */
export const PUSH_NOTICE_AFTER = 3;
/** Reconcile + API write lease (one row in controlPlaneJobRuns). */
export const UPI_ACCOUNTS_LEASE_ID = 'upi-accounts';
/**
 * Longer than the worst run: every client retried and moved, each push at its 15 s timeout (2 x 20 x 15 s = 10 min),
 * plus the reads. A crashed holder frees the lease when it expires.
 */
export const UPI_ACCOUNTS_LEASE_MS = 15 * 60_000;

export interface UpiAccountId {
  upiId: string;
  status: IdStatus;
  addedAt: Date;
  /** addedAt + READY_WAIT_MS, or addedAt when the id was already in the upi-ids doc. */
  readyAt: Date;
  homeClients: string[];
}

export interface UpiAccount {
  code: string;
  name: string;
  provider: Provider;
  status: AccountStatus;
  dailyLimit: number | null;
  /** IST date 'YYYY-MM-DD' the account reached LIMIT_SWITCH_SHARE of dailyLimit; latched for that day. */
  limitHitOn: string | null;
  ids: UpiAccountId[];
  createdAt?: Date;
  updatedAt: Date;
}

export interface QrMoveRow {
  clientId: string;
  from: string | null;
  to: string;
  reason: MoveReason;
  at: Date;
  /** null = GET <repl>/setactiveqr still to be retried. */
  pushedAt: Date | null;
  attempts: number;
  lastError: string | null;
  /** A newer move of the same client replaced this one before its push landed: never retried. */
  supersededAt?: Date;
  /** Set once, when the push failure notice went out. */
  noticedAt?: Date;
}

export interface ClientQr {
  clientId: string;
  qrId: string | null;
}

export interface QrChange {
  clientId: string;
  from: string | null;
  to: string;
  reason: MoveReason;
}

export interface WriteResult {
  dryRun: boolean;
  changes: QrChange[];
  warnings: string[];
}
