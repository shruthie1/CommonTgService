import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type WebChatUserDocument = WebChatUser & Document;

@Schema({
  collection: 'webChatUsers',
  timestamps: true,
  versionKey: false,
})
export class WebChatUser {
  @Prop({ required: true, trim: true })
  webUserId: string;

  @Prop({ trim: true })
  webChatId?: string;

  @Prop({ required: true, trim: true, lowercase: true })
  clientId: string;

  @Prop({ default: 'chat', trim: true })
  stage: string;

  @Prop({ default: 0 })
  totalPaid: number;

  @Prop({ default: 0 })
  highestPaid: number;

  @Prop({ default: 0 })
  callCredits: number;

  @Prop({ type: [Number], default: [] })
  watchedVideos: number[];

  @Prop({ default: false })
  blocked?: boolean;

  @Prop({ trim: true })
  blockedReason?: string;

  @Prop({ type: Date })
  blockedAt?: Date;

  @Prop({ trim: true })
  blockedBy?: string;

  @Prop({ type: Date })
  unblockedAt?: Date;

  @Prop({ trim: true })
  unblockedBy?: string;

  @Prop({ default: 0 })
  fakeAttempts?: number;

  @Prop({ type: [Object], default: [] })
  auditLog?: Array<{
    action: 'block' | 'unblock' | 'uncredit' | 'auto_block';
    at: Date;
    operator: string;
    reason: string;
    deltaCredits?: number;
    deltaAmount?: number;
  }>;

  @Prop({ trim: true })
  linkedMobile?: string;

  // Both fields carry unique sparse indexes. Sparse does not skip an empty array (it indexes as one
  // undefined key), so a second doc with [] fails E11000. Leave the field unset until a real value
  // is added ($addToSet creates it); never default or $setOnInsert it to [].
  @Prop({ type: [String], default: undefined })
  paidUtrs?: string[];

  @Prop({ type: [String], default: undefined })
  paidImageHashes?: string[];

  @Prop({ type: Date, default: () => new Date() })
  lastSeenAt: Date;

  // Web chat funnel (2026-12-24): first time each step happened, written once with $min. No default, so old and
  // never-tracked docs stay unchanged. Counting only: nothing reads them to grant or refuse credits or calls.
  @Prop({ type: Date })
  funnelOpenedAt?: Date;

  @Prop({ type: Date })
  funnelFirstMessageAt?: Date;

  @Prop({ type: Date })
  funnelPaymentPromptAt?: Date;

  // First successful consume-credit (a paid show was played). Written by the server, never by the browser.
  @Prop({ type: Date })
  firstShowAt?: Date;

  // PROVEN linked Telegram chat (tg-aut writes it: #code claim or the ?c= reverse link, 2026-12-29). When set, tg-aut books
  // new web payments in payment_event under this chat id (mobile stays 'web'). Server-side only: no CMS response
  // returns these fields, and logs mask the chat id to the last 4.
  @Prop({ trim: true })
  telegramChatId?: string;

  @Prop({ type: Date })
  telegramLinkedAt?: Date;

  @Prop({ type: Date })
  transcriptGrantedAt?: Date;

  // UNPROVEN chat id the browser sent through tg-aut POST /web-chat/link-chat (#tg=<chatId>, amendment 1, 2026-12-29).
  // tg-aut writes it only after checking this client's userData has the chat; the latest claim wins. Used only for the
  // ledger chat id, Telegram->web blocks and reports, never for transcripts or credits. Never in a CMS response.
  @Prop({ trim: true })
  claimedChatId?: string;

  @Prop({ type: Date })
  claimedChatIdAt?: Date;
}

export const WebChatUserSchema = SchemaFactory.createForClass(WebChatUser);
WebChatUserSchema.index({ webUserId: 1, clientId: 1 }, { unique: true });
WebChatUserSchema.index({ webChatId: 1 }, { sparse: true });
WebChatUserSchema.index({ paidUtrs: 1 }, { unique: true, sparse: true });
WebChatUserSchema.index({ paidImageHashes: 1 }, { unique: true, sparse: true });
