import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export type EmailOutboxType = 'VERIFY_EMAIL_OTP' | 'RESET_PASSWORD_OTP';
export type EmailOutboxStatus = 'PENDING' | 'PROCESSING' | 'SENT' | 'FAILED';

export interface OtpEmailPayload {
  displayName: string;
  otpCode: string;
  ttlMinutes: number;
}

@Entity('email_outbox')
@Index('IDX_email_outbox_status_next_attempt', ['status', 'nextAttemptAt'])
export class EmailOutboxEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 40 })
  type!: EmailOutboxType;

  @Column({ name: 'to_email', type: 'varchar', length: 255 })
  toEmail!: string;

  @Column({ type: 'jsonb' })
  payload!: OtpEmailPayload;

  @Column({ type: 'varchar', length: 20, default: 'PENDING' })
  status!: EmailOutboxStatus;

  @Column({ type: 'int', default: 0 })
  attempts!: number;

  @Column({ name: 'max_attempts', type: 'int', default: 5 })
  maxAttempts!: number;

  @Column({
    name: 'next_attempt_at',
    type: 'timestamptz',
    default: () => 'now()',
  })
  nextAttemptAt!: Date;

  @Column({ name: 'sent_at', type: 'timestamptz', nullable: true })
  sentAt!: Date | null;

  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
