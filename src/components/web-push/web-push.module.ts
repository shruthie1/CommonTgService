import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  PushSubscriptionRecord,
  PushSubscriptionSchema,
} from './schemas/push-subscription.schema';
import { WebPushController } from './web-push.controller';
import { WebPushService } from './web-push.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      {
        name: PushSubscriptionRecord.name,
        schema: PushSubscriptionSchema,
      },
    ]),
  ],
  controllers: [WebPushController],
  providers: [WebPushService],
  exports: [WebPushService],
})
export class WebPushModule {}
