import type { Socket } from 'node:net';
import { Injectable, Logger } from '@nestjs/common';
import type {
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { LearningDatabase } from '../../database/learning-database';
import { connect } from 'amqplib';
import { NOTIFICATION_REQUESTED_ROUTING_KEY } from '@lms/contracts';
import { NotificationOutbox } from './notification-outbox.entity';

/** At-least-once delivery: a crash after confirmation can replay the same eventId. */
@Injectable()
export class NotificationOutboxPublisher
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(NotificationOutboxPublisher.name);
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;

  constructor(private readonly database: LearningDatabase) {}

  onApplicationBootstrap(): void {
    if (!process.env.RABBITMQ_URL) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = this.flush()
        .catch(() => {
          this.logger.warn(
            'Notification outbox delivery failed; pending events will be retried',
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

  async flush(): Promise<void> {
    const url = process.env.RABBITMQ_URL;
    if (!url) return;
    await this.database.run((database) =>
      database.transaction(async (manager) => {
        // Lock only committed rows. Parallel publishers skip each other's batches.
        const rows = await manager
          .getRepository(NotificationOutbox)
          .createQueryBuilder('event')
          .where('event.sentAt IS NULL')
          .orderBy('event.createdAt', 'ASC')
          .addOrderBy('event.id', 'ASC')
          .setLock('pessimistic_write')
          .setOnLocked('skip_locked')
          .take(25)
          .getMany();
        if (!rows.length) return;
        const connection = await connect(url, { timeout: 5000 });
        // amqplib exposes its transport at runtime but omits it from its public types.
        // A socket deadline also bounds setup RPCs and graceful close when the broker stalls.
        const transport = (
          connection.connection as unknown as { stream: Socket }
        ).stream;
        transport.setTimeout(10000, () => transport.destroy());
        connection.on('error', () =>
          this.logger.warn('Notification outbox broker connection error'),
        );
        try {
          const channel = await connection.createConfirmChannel();
          channel.on('error', () =>
            this.logger.warn('Notification outbox channel error'),
          );
          await channel.assertExchange('lms.events', 'topic', {
            durable: true,
          });
          // Match Notification's durable queue so events survive consumer downtime.
          const queue = 'notification.course-review.v1';
          const deadQueue = queue + '.dead';
          await channel.assertQueue(deadQueue, { durable: true });
          await channel.assertQueue(queue, {
            durable: true,
            arguments: {
              'x-dead-letter-exchange': '',
              'x-dead-letter-routing-key': deadQueue,
            },
          });
          await channel.bindQueue(
            queue,
            'lms.events',
            NOTIFICATION_REQUESTED_ROUTING_KEY,
          );
          for (const row of rows) {
            await new Promise<void>((resolve, reject) => {
              const timeout = setTimeout(
                () => reject(new Error('Outbox confirmation timeout')),
                5000,
              );
              try {
                channel.publish(
                  'lms.events',
                  NOTIFICATION_REQUESTED_ROUTING_KEY,
                  Buffer.from(JSON.stringify(row.event)),
                  {
                    persistent: true,
                    contentType: 'application/json',
                    messageId: row.id,
                    correlationId: row.event.correlationId,
                  },
                  (error) => {
                    clearTimeout(timeout);
                    if (error) reject(error);
                    else resolve();
                  },
                );
              } catch (error) {
                clearTimeout(timeout);
                reject(error);
              }
            });
            await manager.update(
              NotificationOutbox,
              { id: row.id },
              { sentAt: new Date() },
            );
          }
        } finally {
          await connection.close().catch(() => undefined);
        }
      }),
    );
  }
}
