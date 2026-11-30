import { AddNotificationOutbox1796001000000 } from '../../database/migrations/1796001000000-AddNotificationOutbox';
it('creates the durable outbox and pending index with a reversible migration', async () => {
  const query = jest.fn();
  const runner = { query };
  const migration = new AddNotificationOutbox1796001000000();
  await migration.up(runner as never);
  expect(query.mock.calls[0][0]).toContain(
    'CREATE TABLE "notification_outbox"',
  );
  expect(query.mock.calls[1][0]).toContain('WHERE "sentAt" IS NULL');
  await migration.down(runner as never);
  expect(query).toHaveBeenLastCalledWith('DROP TABLE "notification_outbox"');
});
