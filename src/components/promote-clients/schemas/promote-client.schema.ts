import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';
import { WarmupPhaseType } from '../../shared/warmup-phases';
import { ClientStatusType } from '../../shared/base-client.service';
import { canonicalizeMobile } from '../../shared/mobile-utils';
import { ClientHelperUtils } from '../../shared/client-helper.utils';

export type PromoteClientDocument = PromoteClient & Document;
@Schema({
  collection: 'promoteClients', versionKey: false, autoIndex: true,
  timestamps: true,
  toJSON: {
    virtuals: true,
    transform: (doc, ret) => {
      delete ret._id;
    } } })  // Specify the collection name here
export class PromoteClient {
  @ApiProperty({ description: 'Telegram account identifier.'})
  @Prop({ required: true })
  tgId: string;

  @ApiProperty({ description: 'Unique mobile number for the Telegram account.'})
  @Prop({ required: true, unique: true, set: canonicalizeMobile })
  mobile: string;

  @ApiPropertyOptional({ description: 'Retired 2026-11-20: no CMS or tg code writes or reads it. Optional so old rows and old callers still validate.'})
  @Prop({ required: false })
  lastActive?: string;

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

  @ApiPropertyOptional({ description: 'Owning main client identifier.'})
  @Prop({ required: false })
  clientId?: string;

  @ApiProperty({ description: 'Operational status for the record.'})
  // F10: no enum on purpose (buffer has ['active','inactive']). tg-platform writes this field through the raw driver
  // and older rows may hold other strings; adding an enum would make CMS saves of those rows fail validation. Count
  // the live values before ever restricting it.
  @Prop({ required: false, default: 'active' })
  status: ClientStatusType;

  @ApiPropertyOptional({ description: 'Operational note attached to the client.'})
  @Prop({ required: false, default: 'Account is functioning properly' })
  message: string;

  @ApiPropertyOptional({ description: 'Timestamp when this account was last consumed by live usage.'})
  @Prop({ required: false, type: Date, default: null })
  lastUsed: Date;
  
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

  @ApiPropertyOptional({ description: 'Timestamp when username was updated or cleared.'})
  @Prop({ required: false, type: Date, default: null })
  usernameUpdatedAt: Date;

  @ApiPropertyOptional({ description: 'Record creation timestamp.'})
  @Prop({ required: false, type: Date, default: null })
  createdAt: Date;

  @ApiPropertyOptional({ description: 'Record last update timestamp.'})
  @Prop({ required: false, type: Date, default: null })
  updatedAt: Date;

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

  @ApiPropertyOptional({ description: 'Last successful connect by a join turn or a health/reconnect check (weekly reconnect order).'})
  @Prop({ required: false, type: Date })
  lastConnectedAt?: Date;
  
  @ApiPropertyOptional({ description: 'Timestamp of the most recent warmup processing attempt.'})
  @Prop({ required: false, type: Date, default: null })
  lastUpdateAttempt: Date;

  @ApiProperty({ description: 'Current consecutive warmup failure count.', default: 0 })
  @Prop({ required: false, type: Number, default: 0 })
  failedUpdateAttempts: number;

  @ApiPropertyOptional({ description: 'Timestamp of the last failed warmup attempt.'})
  @Prop({ required: false, type: Date, default: null })
  lastUpdateFailure: Date;

  // Session (old trusted session for active use)
  @ApiPropertyOptional({ description: 'Session string currently stored for this promote client.'})
  @Prop({ required: false })
  session: string;

  // Align with buffer client
  @ApiProperty({ description: 'Whether the account is currently reserved by an active workflow.'})
  @Prop({ required: false, type: Boolean, default: false })
  inUse: boolean;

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

  // ---- Written by tg-platform promote-clients (declared so CMS reads/writes keep it) ----
  // No default: a doc that never had it stays without it. (daysLeft is not stored on promoteClients:
  // tg-platform keeps the SpamBot verdict in Redis tg::acct::{mobile}; owner 2026-10-28.)
  @ApiPropertyOptional({ description: 'Timestamp of the last inactive-mobile scrape by promote-clients.' })
  @Prop({ required: false, type: Date })
  lastScraped?: Date;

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

export const PromoteClientSchema = SchemaFactory.createForClass(PromoteClient);

// Create index for better performance when querying by clientId
PromoteClientSchema.index({ clientId: 1 });
