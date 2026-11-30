import type { NotificationRequestedEvent } from '@lms/contracts';
import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';
@Entity('notification_outbox')
export class NotificationOutboxEntity {
  @PrimaryColumn('uuid') id!: string;
  @Column('jsonb') event!: NotificationRequestedEvent;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @Column({ type: 'timestamptz', nullable: true }) sentAt!: Date | null;
}
