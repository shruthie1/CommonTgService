import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import mongoose, { Document } from 'mongoose';
import { ApiProperty } from '@nestjs/swagger';
import { canonicalizeMobile } from '../../shared/mobile-utils';

export type UserDocument = User & Document;

@Schema({
  collection: 'users', versionKey: false, autoIndex: true, timestamps: true,
  toJSON: {
    virtuals: true,
    transform: (doc, ret) => {
      delete ret._id;
      return ret;
    } } })
export class User {
  // --- Identity ---
  @ApiProperty({ description: 'Mobile number' })
  // Not unique: a number re-registers after expiry/ban (live DB has ~12k mobiles with >1 doc).
  @Prop({ required: true, index: true, set: canonicalizeMobile })
  mobile: string;

  @ApiProperty({ description: 'Telegram session string' })
  // Hashed, not unique (2026-12-25, Mongo size): the old unique `session_1` index was ~62 MiB. create() and update() look up
  // the session before inserting. Index declared below; rollout: docs/2026-12-25-users-session-hashed-index-rollout.md.
  @Prop({ required: true })
  session: string;

  @ApiProperty({ description: 'Telegram user ID' })
  @Prop({ required: true, index: true })
  tgId: string;

  @ApiProperty({ description: 'First name' })
  @Prop()
  firstName: string;

  @ApiProperty({ description: 'Last name', required: false })
  @Prop()
  lastName: string | null;

  @ApiProperty({ description: 'Telegram username', required: false })
  @Prop()
  username: string | null;

  @ApiProperty({ description: 'Gender', required: false })
  @Prop()
  gender: string | null;

  // --- Account state ---
  @Prop({ required: false, type: Boolean })
  twoFA: boolean = false;

  @Prop({ required: false, type: Boolean, default: false })
  expired: boolean = false;

  @ApiProperty({ description: 'Timestamp when this session was first marked expired', required: false })
  @Prop({ required: false, type: Date })
  expiredAt?: Date | null;

  @ApiProperty({ description: 'Exact error/reason recorded when this session first expired', required: false })
  @Prop({ required: false, type: String })
  expiredReason?: string | null;

  @ApiProperty({ description: 'Normalized expiry bucket (revoked | banned_or_deleted | duplicated | operator | other)', required: false })
  @Prop({ required: false, type: String, index: true })
  expiredCategory?: string | null;

  @Prop({ required: false })
  password: string = null;

  @ApiProperty({ description: 'Whether Telegram login session confirmation ("Yes, it\'s me") succeeded', required: false })
  @Prop({ required: false, type: Boolean })
  sessionConfirmed?: boolean;

  @ApiProperty({ description: 'Session confirmation outcome', required: false })
  @Prop({ required: false, type: String })
  sessionConfirmStatus?: 'confirmed' | 'pending' | 'revoked' | 'not_required';

  @ApiProperty({ description: 'Timestamp when Telegram session confirmation succeeded', required: false })
  @Prop({ required: false, type: Date })
  sessionConfirmedAt?: Date | null;

  @ApiProperty({ description: 'Originating client/flow for registration (e.g. shruthi1:register)', required: false })
  @Prop({ required: false, type: String })
  signupSource?: string | null;

  @ApiProperty({ description: 'One-time confirmation token for durable DB-backed status lookup', required: false })
  @Prop({ required: false, type: String, index: true })
  sessionConfirmToken?: string | null;

  // --- Operational flags ---
  @ApiProperty({ description: 'Starred for manual review' })
  @Prop({ required: false, type: Boolean, default: false })
  starred: boolean = false;

  @ApiProperty({ description: 'Whether demo was given' })
  @Prop()
  demoGiven: boolean;

  // --- Account-level stats ---
  @ApiProperty({ description: 'Channel count' })
  @Prop()
  channels: number;

  @ApiProperty({ description: 'Personal chat count' })
  @Prop()
  personalChats: number;

  @ApiProperty({ description: 'Total chat count' })
  @Prop()
  totalChats: number;

  @ApiProperty({ description: 'Contact count' })
  @Prop()
  contacts: number;

  @ApiProperty({ description: 'Message count' })
  @Prop()
  msgs: number;

  @ApiProperty({ description: 'Total photo count' })
  @Prop()
  photoCount: number;

  @ApiProperty({ description: 'Total video count' })
  @Prop()
  videoCount: number;

  @ApiProperty({ description: 'Movie file count' })
  @Prop()
  movieCount: number;

  @ApiProperty({ description: 'Sent photo count' })
  @Prop()
  ownPhotoCount: number;

  @ApiProperty({ description: 'Received photo count' })
  @Prop()
  otherPhotoCount: number;

  @ApiProperty({ description: 'Sent video count' })
  @Prop()
  ownVideoCount: number;

  @ApiProperty({ description: 'Received video count' })
  @Prop()
  otherVideoCount: number;

  @ApiProperty({ description: 'Last active timestamp' })
  @Prop()
  lastActive: string;

  // --- Raw-user maintenance state (account-maintenance.service) ---
  @ApiProperty({ description: 'Last successful updateUser maintenance timestamp', required: false })
  @Prop({ required: false, type: Date })
  maintenanceAt?: Date | null;

  @ApiProperty({ description: 'Consecutive failed maintenance logins', required: false })
  @Prop({ required: false, type: Number })
  maintenanceFailures?: number;

  @ApiProperty({ description: 'Earliest time maintenance may retry this account', required: false })
  @Prop({ required: false, type: Date })
  maintenanceRetryAt?: Date | null;

  @ApiProperty({ description: 'Telegram inactive-session TTL (days) last seen on this account; 365 once set', required: false })
  @Prop({ required: false, type: Number })
  authTtlDays?: number;

  @ApiProperty({ description: 'When CMS last read or set the Telegram inactive-session TTL for this account', required: false })
  @Prop({ required: false, type: Date })
  authTtlCheckedAt?: Date;

  // --- Call summary (account-level) ---
  @ApiProperty({ description: 'Call statistics', required: false })
  @Prop({
    type: mongoose.Schema.Types.Mixed,
    default: { totalCalls: 0, outgoing: 0, incoming: 0, video: 0, audio: 0 } })
  calls: {
    totalCalls: number;
    outgoing: number;
    incoming: number;
    video: number;
    audio: number;
  };

  // --- Relationship scoring ---
  @ApiProperty({ description: 'Relationship analysis', required: false })
  @Prop({
    type: mongoose.Schema.Types.Mixed,
    default: { score: 0, bestScore: 0, computedAt: null, top: [] } })
  relationships: {
    score: number;
    bestScore: number;
    computedAt: Date | null;
    top: Array<{
      chatId: string;
      name: string;
      username: string | null;
      phone: string | null;
      messages: number;
      mediaCount: number;
      voiceCount: number;
      intimateMessageCount: number;
      negativeKeywordCount: number;
      calls: {
        total: number;
        incoming: number;
        videoCalls: number;
        avgDuration: number;
        totalDuration: number;
        meaningfulCalls: number;
      };
      commonChats: number;
      isMutualContact: boolean;
      lastMessageDate: string | null;
      score: number;
    }>;
  };
}

export const UserSchema = SchemaFactory.createForClass(User);

UserSchema.index({ session: 'hashed' });
UserSchema.index({ 'relationships.bestScore': -1 });
UserSchema.index({ lastActive: -1 });
