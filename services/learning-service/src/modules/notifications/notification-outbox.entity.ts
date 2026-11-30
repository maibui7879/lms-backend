import { Column, Entity, PrimaryColumn } from 'typeorm';
import type { NotificationRequestedEvent } from '@lms/contracts';

@Entity('learning_notification_outbox')
export class NotificationOutbox {
  @PrimaryColumn('uuid') id: string;
  @Column('jsonb') event: NotificationRequestedEvent;
  @Column('timestamptz', { default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;
  @Column('timestamptz', { nullable: true }) sentAt: Date | null;
}
