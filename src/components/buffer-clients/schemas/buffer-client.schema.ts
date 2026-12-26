import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type { PrivacyHideState } from '../../shared/old-main-hide';
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';
import { WarmupPhaseType } from '../../shared/warmup-phases';
import { ClientStatusType } from '../../shared/base-client.service';
import { canonicalizeMobile } from '../../shared/mobile-utils';
import { ClientHelperUtils } from '../../shared/client-helper.utils';

export type SpamStatus = 'free' | 'limited' | 'harsh';
export type SpamCheckSource = 'tg-aut' | 'cms-probe';

export type BufferClientDocument = BufferClient & Document;
@Schema({
  collection: 'bufferClients', versionKey: false, autoIndex: true,
  timestamps: true,
  toJSON: {
    virtuals: true,
    transform: (doc, ret) => {
      delete ret._id;
    } } })  // Specify the collection name here
export class BufferClient {
  @ApiProperty({ description: 'Telegram account identifier.'})
  @Prop({ required: true })
  tgId: string;

  @ApiProperty({ description: 'Unique mobile number for the Telegram account.'})
  @Prop({ required: true, unique: true, set: canonicalizeMobile })
  mobile: string;

  @ApiProperty({ description: 'Session string currently stored for this buffer client.'})
  @Prop({ required: true })
  session: string;

  @ApiProperty({ description: 'Date when this client becomes available for assignment (UTC YYYY-MM-DD).'})
  @Prop({
    required: true,
    // Normalize to date-only on write so the string-based `{ $lte: today }`
    // selection queries can't be defeated by a stored ISO datetime.
    set: (value: string | Date | number) => ClientHelperUtils.normalizeAvailableDate(value) ?? value,
  })
  availableDate: string;

  @ApiProperty({ description: 'Current joined channel count.'})
  @Prop({ required: true, type: Number })
  channels: number;

  @ApiProperty({ description: 'Owning main client identifier.'})
  @Prop({ required: true })
  clientId: string;

  @ApiPropertyOptional({ description: 'Operational note attached to the client.'})
  @Prop({ required: false, default: 'Account is functioning properly' })
  message: string;

  @ApiPropertyOptional({ description: 'Timestamp when this account was last consumed by live usage.'})
  @Prop({ required: false, type: Date, default: null })
  lastUsed: Date;

  @ApiPropertyOptional({ description: 'Timestamp of the most recent periodic health check.'})
  @Prop({ required: false, type: Date, default: null })
  lastChecked: Date;

  @ApiPropertyOptional({ description: 'Timestamp of the most recent periodic health-check attempt (success or failure).'})
  @Prop({ required: false, type: Date })
  lastHealthCheckAttemptAt?: Date;

  @ApiPropertyOptional({ description: 'Telegram inactive-session TTL (days) last seen on this account; 365 once set.' })
  @Prop({ required: false, type: Number })
  authTtlDays?: number;

  @ApiPropertyOptional({ description: 'When CMS last read or set the Telegram inactive-session TTL for this account.' })
  @Prop({ required: false, type: Date })
  authTtlCheckedAt?: Date;

  @ApiPropertyOptional({ description: 'Old-main privacy hide still owed after a swap (shared/old-main-hide.ts): state pending|failed, attempts, nextAt, lastError. Null when nothing is owed.' })
  @Prop({ required: false, type: Object, default: null })
  privacyHide?: PrivacyHideState | null;

  @ApiPropertyOptional({ description: 'Last successful connect by a join turn or a health/reconnect check (weekly reconnect order).'})
  @Prop({ required: false, type: Date })
  lastConnectedAt?: Date;

  @ApiProperty({ description: 'Operational status for the record.', enum: ['active', 'inactive']})
  @Prop({
    required: true,
    enum: ['active', 'inactive'],
    default: 'active',
    type: String,
    description: 'Status of the buffer client' })
  status: ClientStatusType;

  @ApiProperty({ description: 'Whether the account is currently reserved by an active workflow.'})
  @Prop({ required: false, type: Boolean, default: false })
  inUse: boolean;

  @ApiPropertyOptional({ description: 'Timestamp when privacy settings were updated during warmup.'})
  @Prop({ required: false, type: Date, default: null })
  privacyUpdatedAt: Date;

  @ApiPropertyOptional({ description: 'Timestamp when the final profile photo was uploaded.'})
  @Prop({ required: false, type: Date, default: null })
  profilePicsUpdatedAt: Date;

  @ApiPropertyOptional({ description: 'Timestamp when display name and bio were updated.'})
  @Prop({ required: false, type: Date, default: null })
  nameBioUpdatedAt: Date;

  @ApiPropertyOptional({ description: 'Timestamp when legacy profile photos were removed.'})
  @Prop({ required: false, type: Date, default: null })
  profilePicsDeletedAt: Date;

  @ApiPropertyOptional({ description: 'Username set during warmup identity phase.'})
  @Prop({ required: false, type: String, default: null })
  username: string;

  @ApiPropertyOptional({ description: 'Timestamp when username was updated.'})
  @Prop({ required: false, type: Date, default: null })
  usernameUpdatedAt: Date;

  @ApiPropertyOptional({ description: 'Record creation timestamp.'})
  @Prop({ required: false, type: Date, default: null })
  createdAt: Date;

  @ApiPropertyOptional({ description: 'Record last update timestamp.'})
  @Prop({ required: false, type: Date, default: null })
  updatedAt: Date;

  @ApiPropertyOptional({ description: 'Timestamp of the most recent warmup processing attempt.'})
  @Prop({ required: false, type: Date, default: null })
  lastUpdateAttempt: Date;

  @ApiProperty({ description: 'Current consecutive warmup failure count.', default: 0 })
  @Prop({ required: false, type: Number, default: 0 })
  failedUpdateAttempts: number;

  @ApiPropertyOptional({ description: 'Timestamp of the last failed warmup attempt.'})
  @Prop({ required: false, type: Date, default: null })
  lastUpdateFailure: Date;

  @ApiPropertyOptional({ description: 'Timestamp when 2FA was verified or configured.'})
  @Prop({ required: false, type: Date, default: null })
  twoFASetAt: Date;

  @ApiPropertyOptional({ description: 'Timestamp when other Telegram sessions were revoked.'})
  @Prop({ required: false, type: Date, default: null })
  otherAuthsRemovedAt: Date;

  // Warmup tracking
  @ApiProperty({
    description: 'Current warmup lifecycle phase. Every pool document starts enrolled and advances only through lifecycle actions.',
    enum: ['enrolled', 'settling', 'identity', 'growing', 'maturing', 'ready', 'session_rotated'] })
  @Prop({
    required: true,
    type: String,
    enum: ['enrolled', 'settling', 'identity', 'growing', 'maturing', 'ready', 'session_rotated'],
    default: 'enrolled' })
  warmupPhase: WarmupPhaseType;

  @ApiProperty({ description: 'Per-account warmup jitter in days.', default: 0 })
  @Prop({ required: false, type: Number, default: 0 })
  warmupJitter: number;

  @ApiProperty({ description: 'Timestamp when the account entered warmup enrollment.'})
  @Prop({ required: true, type: Date, default: Date.now })
  enrolledAt: Date;

  @ApiPropertyOptional({ description: 'Timestamp of the latest organic activity execution.'})
  @Prop({ required: false, type: Date, default: null })
  organicActivityAt: Date;

  @ApiPropertyOptional({ description: 'Timestamp when a backup session was created and recorded.'})
  @Prop({ required: false, type: Date, default: null })
  sessionRotatedAt: Date;

  // ---- Spam-limit state (written by tg-aut and by the CMS SpamBot probe) ----
  // Deliberately NO defaults: an account that has never been checked must stay without these
  // fields so the picker treats it as eligible-but-unverified. All writers use $set of only the
  // fields they own, so unrelated updates never wipe them.
  @ApiPropertyOptional({ description: 'Last known SpamBot state. harsh = indefinite Telegram limit (never lifted).', enum: ['free', 'limited', 'harsh'] })
  @Prop({ required: false, type: String, enum: ['free', 'limited', 'harsh'] })
  spamStatus?: SpamStatus;

  @ApiPropertyOptional({ description: 'Date the Telegram limit is lifted. Date for dated limits, null for free/harsh.', type: Date, nullable: true })
  @Prop({ required: false, type: Date })
  limitedUntil?: Date | null;

  @ApiPropertyOptional({ description: 'When spamStatus was last determined.', type: Date })
  @Prop({ required: false, type: Date })
  spamCheckedAt?: Date;

  @ApiPropertyOptional({ description: 'Which component wrote the spam state.', enum: ['tg-aut', 'cms-probe'] })
  // 'promote' is an accountHealth / tg::acct source only: no writer puts it on bufferClients (tg-aut recordSpamStatus
  // hardcodes 'tg-aut', CMS setupClient writes 'cms-probe'), so it is not in this enum (F10, checked 2026-11-08).
  @Prop({ required: false, type: String, enum: ['tg-aut', 'cms-probe'] })
  spamCheckSource?: SpamCheckSource;

  @ApiPropertyOptional({ description: 'Cross-process SpamBot-probe / connect lease held by a CMS setupClient run (owner host:pid:uuid, until).', type: Object })
  @Prop({ required: false, type: Object, default: undefined })
  probeLease?: { owner: string; until: Date } | null;

  // ---- Persona assignment ----
  @ApiProperty({ description: 'Assigned first name from pool', required: false })
  @Prop({ required: false, default: null })
  assignedFirstName: string;

  @ApiProperty({ description: 'Assigned last name from pool', required: false })
  @Prop({ required: false, default: null })
  assignedLastName: string;

  @ApiProperty({ description: 'Assigned bio from pool', required: false })
  @Prop({ required: false, default: null })
  assignedBio: string;

  @ApiProperty({ description: 'Assigned profile pic URLs from pool', required: false })
  @Prop({ required: false, type: [String], default: [] })
  assignedProfilePics: string[];
}

export const BufferClientSchema = SchemaFactory.createForClass(BufferClient);
BufferClientSchema.index(
  { clientId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      clientId: { $type: 'string' },
      inUse: true } },
);
BufferClientSchema.index({ clientId: 1, status: 1, inUse: 1, availableDate: 1 });

/** Harsh limits are indefinite on Telegram's side, but we only trust a harsh verdict for this long before re-probing. */
export const HARSH_RECHECK_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Mongo filter fragment that keeps a buffer account eligible for a live swap/assignment only when
 * it has no future-dated limit and is not recently harsh-limited. A harsh verdict older than
 * HARSH_RECHECK_AFTER_MS (or harsh without spamCheckedAt) is eligible again so it can be re-probed.
 * Accounts without the spam fields match. Composed only through $and so it never clobbers a caller's
 * own top-level $or.
 */
export function buildSpamEligibleFilter(now: Date = new Date()): { $and: Array<Record<string, unknown>> } {
  const harshCutoff = new Date(now.getTime() - HARSH_RECHECK_AFTER_MS);
  return {
    $and: [
      {
        $or: [
          { spamStatus: { $ne: 'harsh' } },
          { spamCheckedAt: { $exists: false } },
          { spamCheckedAt: null },
          { spamCheckedAt: { $lte: harshCutoff } },
        ],
      },
      { $or: [{ limitedUntil: { $exists: false } }, { limitedUntil: null }, { limitedUntil: { $lte: now } }] },
    ],
  };
}
