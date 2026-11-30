import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { ATTEMPT_GRADED_V2_ROUTING_KEY } from '@lms/contracts';
import { connect } from 'amqplib';
import { DataSource } from 'typeorm';
import { OutboxEvent } from './outbox-event.entity';

@Injectable()
export class QuizOutboxPublisher
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(QuizOutboxPublisher.name);
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<number | void>;

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  onApplicationBootstrap(): void {
    if (!process.env.RABBITMQ_URL) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = this.flush()
        .catch(() => {
          this.logger.warn(
            'Quiz result delivery failed; pending events will be retried',
          );
        })
        .finally(() => {
          this.running = undefined;
        });
    }, 1000);
    this.timer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }

  async flush(): Promise<number> {
    const url = process.env.RABBITMQ_URL;
    if (!url) return 0;
    return this.dataSource.transaction(async (manager) => {
      const events = manager.getRepository(OutboxEvent);
      const rows = await events
        .createQueryBuilder('event')
        .where('event.status = :status', { status: 'PENDING' })
        .andWhere('event.routingKey = :routingKey', {
          routingKey: ATTEMPT_GRADED_V2_ROUTING_KEY,
        })
        .orderBy('event.occurredAt', 'ASC')
        .addOrderBy('event.id', 'ASC')
        .limit(25)
        .setLock('pessimistic_write')
        .setOnLocked('skip_locked')
        .getMany();
      if (!rows.length) return 0;
      const connection = await connect(url, { timeout: 5000 });
      connection.on('error', () =>
        this.logger.warn('Quiz result broker connection error'),
      );
      try {
        const channel = await connection.createConfirmChannel();
        channel.on('error', () =>
          this.logger.warn('Quiz result broker channel error'),
        );
        await channel.assertExchange('lms.events', 'topic', { durable: true });
        await channel.assertQueue('learning.quiz-results.v2', {
          durable: true,
        });
        await channel.bindQueue(
          'learning.quiz-results.v2',
          'lms.events',
          ATTEMPT_GRADED_V2_ROUTING_KEY,
        );
        // Keep notifications durable even before Notification's first startup.
        const notifications = 'notification.course-review.v1';
        await channel.assertQueue(`${notifications}.dead`, { durable: true });
        await channel.assertQueue(notifications, {
          durable: true,
          arguments: {
            'x-dead-letter-exchange': '',
            'x-dead-letter-routing-key': `${notifications}.dead`,
          },
        });
        await channel.bindQueue(
          notifications,
          'lms.events',
          ATTEMPT_GRADED_V2_ROUTING_KEY,
        );
        for (const row of rows) {
          await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(
              () => reject(new Error('Outbox confirmation timeout')),
              5000,
            );
            channel.publish(
              'lms.events',
              row.routingKey,
              Buffer.from(JSON.stringify(row.payload)),
              {
                persistent: true,
                contentType: 'application/json',
                messageId: row.id,
                correlationId: row.correlationId,
              },
              (error) => {
                clearTimeout(timeout);
                if (error) reject(error);
                else resolve();
              },
            );
          });
          row.status = 'SENT';
          row.publishedAt = new Date();
          await events.save(row);
        }
      } finally {
        await connection.close();
      }
      return rows.length;
    });
  }
}
