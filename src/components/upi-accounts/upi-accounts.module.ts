import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ClientModule } from '../clients/client.module';
import { MonitorModule } from '../monitor/monitor.module';
import { UpiAccountsController } from './upi-accounts.controller';
import { UpiAccountsService } from './upi-accounts.service';
import { UPI_ACCOUNT_MODEL, UPI_QR_MOVE_MODEL, UpiAccountSchema, UpiQrMoveSchema } from './upi-accounts.schemas';

/** UPI accounts: upiAccounts + upiQrMoves (CMS owned). UpiIdService comes from the global UpiIdModule. */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: UPI_ACCOUNT_MODEL, schema: UpiAccountSchema },
      { name: UPI_QR_MOVE_MODEL, schema: UpiQrMoveSchema },
    ]),
    ClientModule,
    MonitorModule,
  ],
  controllers: [UpiAccountsController],
  providers: [UpiAccountsService],
  /** The CMS 5-minute job (ScheduledJobsService) runs reconcile. */
  exports: [UpiAccountsService],
})
export class UpiAccountsModule {}
