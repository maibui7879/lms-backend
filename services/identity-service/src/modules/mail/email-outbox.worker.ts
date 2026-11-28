import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { EmailOutboxEntity } from './entities/email-outbox.entity';
import { MailService } from './mail.service';

@Injectable()
export class EmailOutboxWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EmailOutboxWorker.name);
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;

  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly baseRetryDelayMs: number;

  constructor(
    private readonly dataSource: DataSource,
    private readonly mailService: MailService,
    private readonly configService: ConfigService,
  ) {
    this.pollIntervalMs = Number(
      this.configService.get<string>('EMAIL_OUTBOX_POLL_MS', '2000'),
    );
    this.batchSize = Number(
      this.configService.get<string>('EMAIL_OUTBOX_BATCH_SIZE', '10'),
    );
    this.baseRetryDelayMs = Number(
      this.configService.get<string>('EMAIL_OUTBOX_RETRY_DELAY_MS', '5000'),
    );
  }

  onModuleInit(): void {
    const isTestEnv = this.configService.get<string>('NODE_ENV') === 'test';
    if (isTestEnv) return;

    this.timer = setInterval(() => {
      void this.processBatch();
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async processBatch(): Promise<number> {
    if (this.isRunning) return 0;
    this.isRunning = true;

    try {
      const claimed = await this.claimDueItems();
      for (const item of claimed) {
        await this.deliverItem(item);
      }
      return claimed.length;
    } catch (error) {
      this.logger.error('Outbox batch processing failed', error);
      return 0;
    } finally {
      this.isRunning = false;
    }
  }

  private async claimDueItems(): Promise<EmailOutboxEntity[]> {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(EmailOutboxEntity);
      const rows = await repo
        .createQueryBuilder('outbox')
        .setLock('pessimistic_write')
        .setOnLocked('skip_locked')
        .where('outbox.status = :status', { status: 'PENDING' })
        .andWhere('outbox.next_attempt_at <= now()')
        .orderBy('outbox.created_at', 'ASC')
        .limit(this.batchSize)
        .getMany();

      if (rows.length === 0) return [];

      const ids = rows.map((row) => row.id);
      await repo
        .createQueryBuilder()
        .update(EmailOutboxEntity)
        .set({ status: 'PROCESSING' })
        .whereInIds(ids)
        .execute();

      return rows;
    });
  }

  private async deliverItem(item: EmailOutboxEntity): Promise<void> {
    const repo = this.dataSource.getRepository(EmailOutboxEntity);
    const nextAttemptNumber = item.attempts + 1;

    try {
      if (item.type === 'VERIFY_EMAIL_OTP') {
        await this.mailService.sendOtpEmail(
          item.toEmail,
          item.payload.displayName,
          item.payload.otpCode,
          item.payload.ttlMinutes,
        );
      } else if (item.type === 'RESET_PASSWORD_OTP') {
        await this.mailService.sendPasswordResetEmail(
          item.toEmail,
          item.payload.displayName,
          item.payload.otpCode,
          item.payload.ttlMinutes,
        );
      }

      await repo.update(item.id, {
        status: 'SENT',
        attempts: nextAttemptNumber,
        sentAt: new Date(),
        lastError: null,
      });
    } catch (error) {
      const errorMessage =
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error);

      const exhausted = nextAttemptNumber >= item.maxAttempts;
      const backoffMs =
        this.baseRetryDelayMs * Math.pow(2, Math.max(0, nextAttemptNumber - 1));

      await repo.update(item.id, {
        status: exhausted ? 'FAILED' : 'PENDING',
        attempts: nextAttemptNumber,
        nextAttemptAt: new Date(Date.now() + backoffMs),
        lastError: errorMessage.slice(0, 2000),
      });

      this.logger.warn(
        `Outbox email ${item.id} (${item.toEmail}) attempt ${nextAttemptNumber}/${item.maxAttempts} failed: ${errorMessage}`,
      );
    }
  }
}
