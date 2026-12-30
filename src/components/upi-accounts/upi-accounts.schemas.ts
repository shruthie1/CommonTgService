import * as mongoose from 'mongoose';
import { UPI_ACCOUNTS_COLLECTION, UPI_QR_MOVES_COLLECTION } from './upi-accounts.types';

/**
 * UPI accounts (CMS owned, both collections new). The service writes through the native collection; these schemas
 * declare the indexes (autoIndex). Row shapes: upi-accounts.types.ts (UpiAccount, QrMoveRow).
 */
export const UPI_ACCOUNT_MODEL = 'UpiAccount';
export const UpiAccountSchema = new mongoose.Schema(
  {
    code: { type: String, required: true },
    name: String,
    provider: String,
    status: String,
    dailyLimit: { type: Number, default: null },
    limitHitOn: { type: String, default: null },
    ids: { type: Array, default: [] },
    createdAt: Date,
    updatedAt: Date,
  },
  { collection: UPI_ACCOUNTS_COLLECTION, versionKey: false, autoIndex: true, strict: false },
);
UpiAccountSchema.index({ code: 1 }, { unique: true });

/** Append-only QR move history. pushedAt null = /setactiveqr still to be retried. */
export const UPI_QR_MOVE_MODEL = 'UpiQrMove';
export const UpiQrMoveSchema = new mongoose.Schema(
  {
    clientId: { type: String, required: true },
    from: String,
    to: String,
    reason: String,
    at: Date,
    pushedAt: { type: Date, default: null },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: null },
    supersededAt: Date,
    noticedAt: Date,
  },
  { collection: UPI_QR_MOVES_COLLECTION, versionKey: false, autoIndex: true, strict: false },
);
UpiQrMoveSchema.index({ at: -1 });
UpiQrMoveSchema.index({ clientId: 1, at: -1 });
UpiQrMoveSchema.index({ pushedAt: 1 });
