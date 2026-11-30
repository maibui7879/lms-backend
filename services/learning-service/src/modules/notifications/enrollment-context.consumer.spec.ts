import { connect } from 'amqplib';
import type { ChannelModel, ConsumeMessage } from 'amqplib';
import { parseContract } from '@lms/contracts';
import { HttpException } from '@nestjs/common';
import { EnrollmentContextConsumer } from './enrollment-context.consumer';
import providers from '../../../test/fixtures/learning-providers.mock.json';

jest.mock('amqplib', () => ({ connect: jest.fn() }));

it('initializes the pinned enrollment outside user APIs, acknowledges only after commit, and dead-letters invalid input', async () => {
  const previousUrl = process.env.RABBITMQ_URL;
  process.env.RABBITMQ_URL = 'amqp://test';
  let consume!: (message: ConsumeMessage | null) => void;
  const order: string[] = [];
  const channel = {
    on: jest.fn(),
    assertExchange: jest.fn(),
    assertQueue: jest.fn(),
    bindQueue: jest.fn(),
    prefetch: jest.fn(),
    consume: jest.fn(async (_queue, callback) => {
      consume = callback;
    }),
    ack: jest.fn(() => order.push('ack')),
    nack: jest.fn(),
  };
  const connection = {
    on: jest.fn(),
    createChannel: async () => channel,
    close: jest.fn(async () => undefined),
  };
  (connect as jest.Mock).mockResolvedValue(connection);
  const initialize = jest.fn(async () => {
    order.push('initialize');
  });
  const structure = parseContract(
    'CourseLearningStructure',
    providers.course.structure,
  );
  const fetchStructure = jest.fn(async () => {
    order.push('fetch');
    return structure;
  });
  const manager = {};
  const database = {
    run: async (fn: (db: unknown) => Promise<void>) =>
      fn({
        transaction: async (fn: (m: unknown) => Promise<void>) => {
          order.push('begin');
          await fn(manager);
          order.push('commit');
        },
      }),
  };
  const consumer = new EnrollmentContextConsumer(
    database as never,
    { structure: fetchStructure } as never,
    { initializeNotificationContext: initialize } as never,
  );
  try {
    await consumer.onApplicationBootstrap();
    const setup = (connect as jest.Mock).mock.calls[0][1].recovery.setup;
    await setup(connection as unknown as ChannelModel);
    const event = {
      eventId: '11111111-1111-4111-8111-111111111111',
      eventType: 'course.enrollment.created',
      version: 2,
      producer: 'course-service',
      occurredAt: '2026-01-15T09:00:00Z',
      correlationId: '11111111-1111-4111-8111-111111111111',
      payload: providers.course.enrollment,
    };
    const message = {
      content: Buffer.from(JSON.stringify(event)),
    } as ConsumeMessage;
    consume(message);
    await new Promise(setImmediate);
    expect(order).toEqual(['fetch', 'begin', 'initialize', 'commit', 'ack']);
    expect(initialize).toHaveBeenCalledWith(
      manager,
      providers.course.enrollment,
      structure,
    );
    consume({ content: Buffer.from('{}') } as ConsumeMessage);
    await new Promise(setImmediate);
    expect(channel.nack).toHaveBeenCalledWith(expect.anything(), false, false);
    channel.nack.mockClear();
    for (const status of [400, 403, 404, 409, 422]) {
      fetchStructure.mockRejectedValueOnce(
        new HttpException('Business rejection', status),
      );
      consume(message);
      await new Promise(setImmediate);
      expect(channel.nack).toHaveBeenLastCalledWith(message, false, false);
    }
    expect(channel.nack).toHaveBeenCalledTimes(5);
    expect(initialize).toHaveBeenCalledTimes(1);
    initialize.mockRejectedValueOnce(
      new HttpException('Invalid pinned version', 409),
    );
    consume(message);
    await new Promise(setImmediate);
    expect(channel.nack).toHaveBeenCalledTimes(6);
    expect(channel.nack).toHaveBeenLastCalledWith(message, false, false);

    jest.useFakeTimers();
    try {
      for (const status of [408, 429, 503]) {
        channel.nack.mockClear();
        fetchStructure.mockRejectedValueOnce(
          new HttpException('Transient failure', status),
        );
        consume(message);
        await jest.advanceTimersByTimeAsync(4999);
        expect(channel.nack).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        expect(channel.nack).toHaveBeenCalledWith(message, false, true);
      }
    } finally {
      jest.useRealTimers();
    }
  } finally {
    await consumer.beforeApplicationShutdown();
    if (previousUrl === undefined) delete process.env.RABBITMQ_URL;
    else process.env.RABBITMQ_URL = previousUrl;
  }
});
