import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type PushSubscriptionDocument = PushSubscriptionRecord & Document;

@Schema({
  collection: 'pushSubscriptions',
  timestamps: true,
  versionKey: false,
})
export class PushSubscriptionRecord {
  @Prop({ required: true, trim: true })
  endpoint: string;

  @Prop({ required: true, trim: true, lowercase: true })
  clientId: string;

  @Prop({ required: true, trim: true })
  clientName: string;

  @Prop({ required: true, type: Object })
  keys: {
    p256dh: string;
    auth: string;
  };

  @Prop({ default: 'Asia/Kolkata', trim: true })
  timezone: string;

  @Prop({ default: '/chat', trim: true })
  chatUrl: string;

  @Prop({ default: () => Date.now() })
  lastActiveAt: number;

  @Prop({ default: 0 })
  lastSentAt: number;

  @Prop({ default: '' })
  lastSentLocalDate: string;

  @Prop({ default: 0 })
  sentCountToday?: number;

  @Prop({ default: '' , trim: true })
  region?: string;

  @Prop({ default: 'en', trim: true, lowercase: true })
  language?: string;

  @Prop({ type: Number, default: null })
  activeHour?: number | null;

  @Prop({ default: 0 })
  consecutiveFailures: number;
}

export const PushSubscriptionSchema = SchemaFactory.createForClass(PushSubscriptionRecord);
PushSubscriptionSchema.index({ endpoint: 1, clientId: 1 }, { unique: true });
PushSubscriptionSchema.index({ lastSentAt: 1, lastActiveAt: 1 });
PushSubscriptionSchema.index({ consecutiveFailures: 1, lastSentAt: 1, lastActiveAt: 1 });
