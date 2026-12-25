import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { UserData, UserDataSchema } from './schemas/user-data.schema';
import { UserDataService } from './user-data.service';
import { UserDataController } from './user-data.controller';
import { InitModule } from '../ConfigurationInit/init.module';
import { DailyAnalyticsModule } from '../daily-analytics/daily-analytics.module';
import { UserDataRetentionService } from './user-data.retention';

@Module({
  imports: [
    InitModule,
    DailyAnalyticsModule,
    MongooseModule.forFeature([{ name: UserData.name, schema: UserDataSchema, collection: "userData" }])],
  controllers: [UserDataController],
  providers: [UserDataService, UserDataRetentionService],
  exports: [UserDataService, UserDataRetentionService]
})
export class UserDataModule { }
