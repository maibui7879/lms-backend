import { NotificationOutboxPublisher } from './notification-outbox.publisher';
import { NotificationOutbox } from './notification-outbox.entity';
import { NOTIFICATION_REQUESTED_ROUTING_KEY } from '@lms/contracts';
import { connect } from 'amqplib';
jest.mock('amqplib', () => ({ connect: jest.fn() }));
it('confirms persistent events before marking sent and leaves failures pending', async () => {
  process.env.RABBITMQ_URL = 'amqp://test';
  const row = { id: 'event', event: { correlationId: 'correlation' } };
  const qb: Record<string, jest.Mock> = {};
  for (const key of [
    'where',
    'orderBy',
    'addOrderBy',
    'setLock',
    'setOnLocked',
    'take',
  ])
    qb[key] = jest.fn(() => qb);
  qb.getMany = jest.fn(async () => [row]);
  const update = jest.fn();
  const manager = {
    getRepository: () => ({ createQueryBuilder: () => qb }),
    update,
  };
  const db = {
    transaction: async (fn: (m: unknown) => unknown) => fn(manager),
  };
  const channel = {
    on: jest.fn(),
    assertExchange: jest.fn(),
    assertQueue: jest.fn(),
    bindQueue: jest.fn(),
    publish: jest.fn((_e, _k, _b, _o, cb) => cb(null)),
  };
  const close = jest.fn();
  (connect as jest.Mock).mockResolvedValue({
    on: jest.fn(),
    createConfirmChannel: async () => channel,
    close: close.mockResolvedValue(undefined),
    connection: { stream: { setTimeout: jest.fn(), destroy: jest.fn() } },
  });
  const publisher = new NotificationOutboxPublisher({
    run: async (fn: (db: unknown) => unknown) => fn(db),
  } as never);
  await publisher.flush();
  expect(channel.publish).toHaveBeenCalledWith(
    'lms.events',
    NOTIFICATION_REQUESTED_ROUTING_KEY,
    expect.any(Buffer),
    expect.objectContaining({ persistent: true, messageId: 'event' }),
    expect.any(Function),
  );
  expect(update).toHaveBeenCalledWith(
    NotificationOutbox,
    { id: 'event' },
    { sentAt: expect.any(Date) },
  );
  update.mockClear();
  channel.publish.mockImplementationOnce((_e, _k, _b, _o, cb) =>
    cb(new Error('broker nack')),
  );
  await expect(publisher.flush()).rejects.toThrow('broker nack');
  expect(update).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledTimes(2);
  update.mockClear();
  (connect as jest.Mock).mockRejectedValueOnce(new Error('broker down'));
  await expect(publisher.flush()).rejects.toThrow('broker down');
  expect(update).not.toHaveBeenCalled();
  // A later flush reconnects and reuses the same durable event ID.
  await publisher.flush();
  expect(update).toHaveBeenCalledTimes(1);
  update.mockClear();
  jest.useFakeTimers();
  try {
    channel.publish.mockImplementationOnce(() => false);
    const pending = expect(publisher.flush()).rejects.toThrow(
      'Outbox confirmation timeout',
    );
    await jest.advanceTimersByTimeAsync(5000);
    await pending;
    expect(update).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
  delete process.env.RABBITMQ_URL;
});
