import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  PAYMENT_PROOF_COLLECTION,
  PAYMENT_PROOF_MODEL,
  PaymentProofSchema,
} from '../payment-proofs/schemas/payment-proof.schema';
import { WebChatUser, WebChatUserSchema } from './schemas/web-chat-user.schema';
import { WebChatController } from './web-chat.controller';
import { WebChatService } from './web-chat.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: WebChatUser.name, schema: WebChatUserSchema },
      {
        name: PAYMENT_PROOF_MODEL,
        schema: PaymentProofSchema,
        collection: PAYMENT_PROOF_COLLECTION,
      },
    ]),
  ],
  controllers: [WebChatController],
  providers: [WebChatService],
  exports: [WebChatService],
})
export class WebChatModule {}
