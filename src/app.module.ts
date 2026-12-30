import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { UsersModule } from './components/users/users.module';
import { UserDataModule } from './components/user-data/user-data.module';
import { ClientModule } from './components/clients/client.module';
import { TelegramModule } from './components/Telegram/Telegram.module';
import { BufferClientModule } from './components/buffer-clients/buffer-client.module';
import { ActiveChannelsModule } from './components/active-channels/active-channels.module';
import { InitModule } from './components/ConfigurationInit/init.module';
import { ChannelsModule } from './components/channels/channels.module';
import { AppController } from './app.controller';
import { LoggerMiddleware } from './middlewares/logger.middleware';
import { BuildModule } from './components/builds/build.module';
import { TranslateModule } from './components/translate/translate.module';
import { UpiIdModule } from './components/upi-ids/upi-ids.module';
import { PromoteMsgModule } from './components/promote-msgs/promote-msgs.module';
import { StatModule } from './components/stats/stat.module';
import { Stat2Module } from './components/stats2/stat2.module';
import { PromoteStatModule } from './components/promote-stats/promote-stat.module';
import { PromoteClientModule } from './components/promote-clients/promote-client.module';
import { TgSignupModule } from './components/TgSignup/tg-signup.module';
import { TransactionModule } from './components/transactions/transaction.module';
import { TimestampModule } from './components/timestamps/timestamp.module';
import { DynamicDataModule } from './components/dynamic-data/dynamic-data.module';
import { SessionModule } from './components/session-manager';
import { IpManagementModule } from './components/ip-management/ip-management.module';
import { WebshareProxyModule } from './components/webshare-proxy/webshare-proxy.module';
import { APP_GUARD , APP_FILTER} from '@nestjs/core';
import { AuthGuard } from './guards';
import { BotsModule } from './components';
import { ExceptionsFilter } from './interceptors';
import { EventManagerModule } from './components/event-manager/event-manager.module';
import { CollectionInsightsModule } from './components/collection-insights/collection-insights.module';
import { DailyAnalyticsModule } from './components/daily-analytics/daily-analytics.module';
import { MonitorModule } from './components/monitor/monitor.module';
import { FakePaymentModule } from './components/fake-payment/fake-payment.module';
import { PaymentProofsModule } from './components/payment-proofs/payment-proofs.module';
import { PaymentUncreditModule } from './components/payment-uncredit/payment-uncredit.module';
import { PaymentHealthModule } from './components/payment-health/payment-health.module';
import { FileModule } from './components/files/file.module';
import { ClientChannelsModule } from './components/client-channels/client-channels.module';
import { WebPushModule } from './components/web-push/web-push.module';
import { ReviewAlertsModule } from './components/review-alerts/review-alerts.module';
import { WebChatModule } from './components/web-chat/web-chat.module';
import { UpiAccountsModule } from './components/upi-accounts/upi-accounts.module';
import { AppService } from './app.service';
import { RuntimeConfigService } from './control-plane/config/runtime-config.service';
import { ScheduledJobsService } from './control-plane/jobs/scheduled-jobs.service';
import { AccountMaintenanceService } from './control-plane/maintenance/account-maintenance.service';

@Module({
  imports: [
    InitModule,
    TelegramModule,
    TranslateModule,
    BotsModule,
    ActiveChannelsModule,
    ClientModule,
    EventManagerModule,
    SessionModule,
    IpManagementModule,
    WebshareProxyModule,
    UserDataModule,
    UsersModule,
    BufferClientModule,
    ChannelsModule,
    PromoteClientModule,
    BuildModule,
    UpiIdModule,
    PromoteMsgModule,
    PromoteStatModule,
    DailyAnalyticsModule,
    MonitorModule,
    FakePaymentModule,
    PaymentProofsModule,
    PaymentUncreditModule,
    PaymentHealthModule,
    StatModule,
    Stat2Module,
    TgSignupModule,
    TransactionModule,
    TimestampModule,
    DynamicDataModule,
    CollectionInsightsModule,
    ClientChannelsModule,
    WebPushModule,
    ReviewAlertsModule,
    WebChatModule,
    UpiAccountsModule,
    FileModule.register(),
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: AuthGuard,
    },
    {
      provide: APP_FILTER,
      useClass: ExceptionsFilter
    },
    RuntimeConfigService,
    AccountMaintenanceService,
    AppService,
    ScheduledJobsService,
  ],
  controllers: [AppController],
  exports: [
    TelegramModule,
    ActiveChannelsModule,
    ClientModule,
    UserDataModule,
    UsersModule,
    BufferClientModule,
    ChannelsModule,
    PromoteClientModule,
    TgSignupModule,
    TransactionModule,
    TimestampModule,
    EventManagerModule,
    CollectionInsightsModule,
  ]
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(LoggerMiddleware).forRoutes('*');
  }
}
