import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { WebChatUser, WebChatUserSchema } from './schemas/web-chat-user.schema';
import { WebChatController } from './web-chat.controller';
import { WebChatService } from './web-chat.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: WebChatUser.name, schema: WebChatUserSchema },
    ]),
  ],
  controllers: [WebChatController],
  providers: [WebChatService],
  exports: [WebChatService],
})
export class WebChatModule {}
