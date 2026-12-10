import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export const CLIENT_CHANNELS_COLLECTION = 'clientChannels';
export const CLIENT_CHANNEL_MODEL = 'ClientChannel';

export type ClientChannelDocument = ClientChannel & Document;

/**
 * One Telegram channel of one client (owner 2026-12-07, per-client channels). Internal only: no public endpoint returns
 * it (maskedcls reads `clients`, not this). `ownerMobile` is the pool account that created the channel; swap candidates
 * and join selection skip it (readChannelOwnerMobiles). A reused pair channel has no owner on record (null).
 */
@Schema({ collection: CLIENT_CHANNELS_COLLECTION, versionKey: false, timestamps: false })
export class ClientChannel {
    @Prop({ required: true })
    clientId: string;

    /** Bot API form (-100...). Null when it could not be resolved without a connect. */
    @Prop({ type: String, default: null })
    channelId: string | null;

    @Prop({ required: true })
    username: string;

    @Prop({ type: String, default: null })
    ownerMobile: string | null;

    @Prop({ type: [String], default: [] })
    admins: string[];

    @Prop({ type: Number, default: null })
    pinnedMsgId: number | null;

    /**
     * 'pending' (2026-12-07): the owner is reserved before any Telegram action, so readChannelOwnerMobiles excludes it
     * at once. Finalised to 'active' on success; kept when a channel may exist; deleted only when none was created.
     * Every channel read filters status 'active', so a pending doc is never served.
     */
    @Prop({ required: true, enum: ['pending', 'active', 'retired'] })
    status: 'pending' | 'active' | 'retired';

    @Prop({ required: true, enum: ['reused', 'new'] })
    source: 'reused' | 'new';

    @Prop({ type: Date, required: true })
    createdAt: Date;

    @Prop({ type: Date, default: null })
    retiredAt: Date | null;

    /** Why the doc was retired (e.g. operator retire-pending). The owner stays excluded either way. */
    @Prop({ type: String, default: null })
    retiredReason: string | null;

    @Prop({ type: Date, default: null })
    nextPostAt: Date | null;

    @Prop({ type: Date, default: null })
    lastPostAttemptAt: Date | null;

    @Prop({ type: Date, default: null })
    lastPublishedAt: Date | null;

    @Prop({ type: Number, default: null })
    lastPublishedMessageId: number | null;

    @Prop({ type: String, default: null })
    lastPostText: string | null;

    @Prop({ type: String, enum: ['availability', 'engagement'], default: null })
    lastPostKind: 'availability' | 'engagement' | null;

    /** Private supergroup identity, saved before linking so retries reuse the same group. */
    @Prop({ type: String, default: null })
    discussionGroupId: string | null;

    @Prop({ type: String, default: null })
    discussionGroupAccessHash: string | null;

    /** A lost CreateChannel response needs reconciliation, never another blind creation. */
    @Prop({ type: Date, default: null })
    discussionCreationAttemptedAt: Date | null;
}

export const ClientChannelSchema = SchemaFactory.createForClass(ClientChannel);
/** At most one active channel per client. */
ClientChannelSchema.index({ clientId: 1 }, { unique: true, partialFilterExpression: { status: 'active' } });
/** One channel per owner account, ever. Partial: reused docs carry ownerMobile null. */
ClientChannelSchema.index({ ownerMobile: 1 }, { unique: true, partialFilterExpression: { ownerMobile: { $type: 'string' } } });
