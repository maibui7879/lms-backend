import { HttpException, Injectable, Logger } from '@nestjs/common';
import type {
  BeforeApplicationShutdown,
  OnApplicationBootstrap,
} from '@nestjs/common';
import {
  ENROLLMENT_CREATED_V2_ROUTING_KEY,
  parseContract,
} from '@lms/contracts';
import { connect } from 'amqplib';
import type { ChannelModel, RecoveringChannelModel } from 'amqplib';
import { LearningDatabase } from '../../database/learning-database';
import { CourseClient } from '../../integrations/course.client';
import { ProgressService } from '../progress/progress.service';

/** Enrollment delivery may race quiz delivery; context resolves pending notification checks. */
@Injectable()
export class EnrollmentContextConsumer
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(EnrollmentContextConsumer.name);
  private connection?: RecoveringChannelModel;
  private stopped = false;

  constructor(
    private readonly database: LearningDatabase,
    private readonly course: CourseClient,
    private readonly progress: ProgressService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!process.env.RABBITMQ_URL) return;
    this.connection = await connect(process.env.RABBITMQ_URL, {
      timeout: 5000,
      recovery: {
        waitForConnect: false,
        setup: (connection: ChannelModel) => this.subscribe(connection),
      },
    });
    this.connection.on('error', () =>
      this.logger.warn('Enrollment context connection error'),
    );
    this.connection.on('connect-failed', () =>
      this.logger.warn('Enrollment context broker unavailable; retrying'),
    );
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stopped = true;
    await this.connection?.close().catch(() => undefined);
  }

  private async subscribe(connection: ChannelModel): Promise<void> {
    connection.on('error', () =>
      this.logger.warn('Enrollment context connection error'),
    );
    const channel = await connection.createChannel();
    let closed = false;
    channel.on('error', () =>
      this.logger.warn('Enrollment context channel error'),
    );
    channel.on('close', () => {
      closed = true;
      void connection.close().catch(() => undefined);
    });
    const queue = 'learning.enrollment-context.v2';
    await channel.assertExchange('lms.events', 'topic', { durable: true });
    await channel.assertQueue(`${queue}.dead`, { durable: true });
    await channel.assertQueue(queue, {
      durable: true,
      arguments: {
        'x-dead-letter-exchange': '',
        'x-dead-letter-routing-key': `${queue}.dead`,
      },
    });
    await channel.bindQueue(
      queue,
      'lms.events',
      ENROLLMENT_CREATED_V2_ROUTING_KEY,
    );
    await channel.prefetch(1);
    await channel.consume(
      queue,
      (message) => {
        if (!message) {
          void connection.close().catch(() => undefined);
          return;
        }
        void (async () => {
          let event;
          try {
            event = parseContract(
              'EnrollmentCreatedV2Event',
              JSON.parse(message.content.toString()),
            );
          } catch {
            channel.nack(message, false, false);
            return;
          }
          // Retry transient Course/database failures at a bounded rate. Never acknowledge before commit.
          try {
            const structure = await this.course.structure(event.payload, {
              userId: event.payload.userId,
              authorization: '',
              requestId: event.correlationId,
            });
            await this.database.run((database) =>
              database.transaction((manager) =>
                this.progress.initializeNotificationContext(
                  manager,
                  event.payload,
                  structure,
                ),
              ),
            );
            if (!closed) channel.ack(message);
          } catch (error) {
            if (error instanceof HttpException) {
              const status = error.getStatus();
              if (
                status >= 400 &&
                status < 500 &&
                status !== 408 &&
                status !== 429
              ) {
                this.logger.warn(
                  'Pinned enrollment context was rejected; sent to DLQ',
                );
                if (!closed && !this.stopped)
                  channel.nack(message, false, false);
                return;
              }
            }
            this.logger.warn(
              'Could not initialize pinned enrollment context; retrying',
            );
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 5000);
              timer.unref();
            });
            if (!closed && !this.stopped) channel.nack(message, false, true);
          }
        })().catch(() => {
          void connection.close().catch(() => undefined);
        });
      },
      { noAck: false },
    );
  }
}
