import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { WebPushModule } from '../web-push/web-push.module';
import { PaymentProofsModule } from '../payment-proofs/payment-proofs.module';
import { PAYMENT_PROOF_COLLECTION, PAYMENT_PROOF_MODEL, PaymentProofSchema } from '../payment-proofs/schemas/payment-proof.schema';
import {
    OPERATOR_PUSH_SUBSCRIPTION_MODEL, OperatorPushSubscriptionSchema, REVIEW_ALERT_MODEL, ReviewAlertSchema,
} from './schemas/review-alerts.schemas';
import { ReviewAlertsController } from './review-alerts.controller';
import { ReviewAlertsService } from './review-alerts.service';

/** Review push alerts: operatorPushSubscriptions + reviewAlerts (CMS owned); reads paymentProofs (no index changes). */
@Module({
    imports: [
        MongooseModule.forFeature([
            { name: OPERATOR_PUSH_SUBSCRIPTION_MODEL, schema: OperatorPushSubscriptionSchema },
            { name: REVIEW_ALERT_MODEL, schema: ReviewAlertSchema },
            { name: PAYMENT_PROOF_MODEL, schema: PaymentProofSchema, collection: PAYMENT_PROOF_COLLECTION },
        ]),
        WebPushModule,
        PaymentProofsModule,
    ],
    controllers: [ReviewAlertsController],
    providers: [ReviewAlertsService],
    /** The CMS minute job (ScheduledJobsService) runs runOnce. */
    exports: [ReviewAlertsService],
})
export class ReviewAlertsModule {}
