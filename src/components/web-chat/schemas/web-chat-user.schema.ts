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

  @Prop({ trim: true })
  linkedMobile?: string;

  @Prop({ type: [String], default: [] })
  paidUtrs: string[];

  @Prop({ type: [String], default: [] })
  paidImageHashes: string[];

  @Prop({ type: Date, default: () => new Date() })
  lastSeenAt: Date;
}

export const WebChatUserSchema = SchemaFactory.createForClass(WebChatUser);
WebChatUserSchema.index({ webUserId: 1, clientId: 1 }, { unique: true });
WebChatUserSchema.index({ paidUtrs: 1 }, { unique: true, sparse: true });
WebChatUserSchema.index({ paidImageHashes: 1 }, { unique: true, sparse: true });
