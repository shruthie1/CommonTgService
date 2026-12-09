import { Module, forwardRef } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { BufferClientModule } from '../buffer-clients/buffer-client.module';
import { ClientModule } from '../clients/client.module';
import { BotsModule } from '../bots/bots.module';
import { UsersModule } from '../users/users.module';
import { CLIENT_CHANNEL_MODEL, CLIENT_CHANNELS_COLLECTION, ClientChannelSchema } from './client-channel.schema';
import { ClientChannelsController } from './client-channels.controller';
import { ClientChannelsService } from './client-channels.service';
import { ClientChannelPostsService } from './client-channel-posts.service';
import { CLIENT_CHANNEL_COMMENT_MODEL, ClientChannelCommentSchema } from './client-channel-comment-state.schema';

@Module({
    imports: [
        MongooseModule.forFeature([
            { name: CLIENT_CHANNEL_MODEL, schema: ClientChannelSchema, collection: CLIENT_CHANNELS_COLLECTION },
            { name: CLIENT_CHANNEL_COMMENT_MODEL, schema: ClientChannelCommentSchema },
        ]),
        forwardRef(() => BufferClientModule),
        forwardRef(() => ClientModule),
        forwardRef(() => BotsModule),
        forwardRef(() => UsersModule),
    ],
    controllers: [ClientChannelsController],
    providers: [ClientChannelsService, ClientChannelPostsService],
    exports: [ClientChannelsService, ClientChannelPostsService],
})
export class ClientChannelsModule {}
