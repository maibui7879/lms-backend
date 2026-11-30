import { Module } from '@nestjs/common';
import { LearningDatabaseModule } from '../../database/learning-database.module';
import { NotificationOutboxPublisher } from './notification-outbox.publisher';
@Module({
  imports: [LearningDatabaseModule],
  providers: [NotificationOutboxPublisher],
})
export class NotificationsModule {}
