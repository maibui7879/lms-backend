import { connect } from 'amqplib';
import { OutboxEvent } from './outbox-event.entity';
import { QuizOutboxPublisher } from './quiz-outbox.publisher';

jest.mock('amqplib', () => ({ connect: jest.fn() }));

describe('QuizOutboxPublisher', () => {
  const previousUrl = process.env.RABBITMQ_URL;
  afterEach(() => {
    if (previousUrl === undefined) delete process.env.RABBITMQ_URL;
    else process.env.RABBITMQ_URL = previousUrl;
    jest.clearAllMocks();
  });

  it('publishes the committed event and marks it sent after broker confirmation', async () => {
    process.env.RABBITMQ_URL = 'amqp://broker';
    const row = {
      id: '11111111-1111-4111-8111-111111111111',
      status: 'PENDING',
      routingKey: 'quiz.attempt.graded.v2',
      correlationId: 'correlation-1',
      payload: { eventId: '11111111-1111-4111-8111-111111111111', version: 2 },
    } as OutboxEvent;
    const query = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      setLock: jest.fn().mockReturnThis(),
      setOnLocked: jest.fn().mockReturnThis(),
      getMany: jest.fn(async () => [row]),
    };
    const events = {
      createQueryBuilder: () => query,
      save: jest.fn(async () => undefined),
    };
    const manager = {
      getRepository: (entity: unknown) =>
        entity === OutboxEvent ? events : undefined,
    };
    const channel = {
      on: jest.fn(),
      assertExchange: jest.fn(async () => undefined),
      assertQueue: jest.fn(async () => undefined),
      bindQueue: jest.fn(async () => undefined),
      publish: jest.fn(
        (
          _exchange,
          _routing,
          _body,
          _options,
          callback: (error: null) => void,
        ) => {
          callback(null);
          return true;
        },
      ),
    };
    const connection = {
      on: jest.fn(),
      createConfirmChannel: jest.fn(async () => channel),
      close: jest.fn(async () => undefined),
    };
    jest.mocked(connect).mockResolvedValue(connection as never);
    const publisher = new QuizOutboxPublisher({
      transaction: (fn: (manager: unknown) => Promise<number>) => fn(manager),
    } as never);
    expect(await publisher.flush()).toBe(1);
    expect(channel.bindQueue).toHaveBeenCalledWith(
      'learning.quiz-results.v2',
      'lms.events',
      'quiz.attempt.graded.v2',
    );
    expect(channel.publish).toHaveBeenCalledWith(
      'lms.events',
      'quiz.attempt.graded.v2',
      Buffer.from(JSON.stringify(row.payload)),
      expect.objectContaining({ persistent: true, messageId: row.id }),
      expect.any(Function),
    );
    expect(channel.bindQueue).toHaveBeenCalledWith(
      'notification.course-review.v1',
      'lms.events',
      'quiz.attempt.graded.v2',
    );
    expect(row.status).toBe('SENT');
    expect(row.publishedAt).toBeInstanceOf(Date);
    expect(events.save).toHaveBeenCalledTimes(1);
  });
});
