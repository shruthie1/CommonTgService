import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export const CLIENT_CHANNEL_COMMENT_MODEL = 'ClientChannelCommentState';
export const CLIENT_CHANNEL_COMMENT_COLLECTION = 'clientChannelCommentState';
export type ClientChannelCommentDocument = ClientChannelCommentState & Document<string>;

/** One watermark per managed user + Telegram channel, independent of legacy shared client records. */
@Schema({ collection: CLIENT_CHANNEL_COMMENT_COLLECTION, versionKey: false, timestamps: false })
export class ClientChannelCommentState {
    @Prop({ type: String, required: true })
    _id: string;

    @Prop({ type: Number, default: 0 })
    lastAttemptedPostId: number;

    @Prop({ type: Date, default: null })
    lastAttemptAt: Date | null;

    @Prop({ type: Number, default: 0 })
    lastPublishedPostId: number;

    @Prop({ type: Date, default: null })
    lastPublishedAt: Date | null;
}

export const ClientChannelCommentSchema = SchemaFactory.createForClass(ClientChannelCommentState);
