import { AddSentOutboxStatus1796101000000 } from './migrations/1796101000000-AddSentOutboxStatus';
import { ReconcileOutboxPublishedConstraint1796101000001 } from './migrations/1796101000001-ReconcileOutboxPublishedConstraint';

it('extends legacy outbox enums idempotently without rewriting published events', async () => {
  const runner = { query: jest.fn(async (_sql: string) => undefined) };
  const migration = new AddSentOutboxStatus1796101000000();
  await migration.up(runner as never);
  expect(runner.query).toHaveBeenCalledWith(
    "ALTER TYPE outbox_status ADD VALUE IF NOT EXISTS 'SENT'",
  );
  await expect(migration.down()).rejects.toThrow(
    'SENT events must be preserved',
  );
});

it('preserves legacy published records and timestamp integrity for SENT records', async () => {
  const runner = { query: jest.fn(async (_sql: string) => undefined) };
  await new ReconcileOutboxPublishedConstraint1796101000001().up(
    runner as never,
  );
  expect(runner.query).toHaveBeenCalledWith(
    'ALTER TABLE outbox_events DROP CONSTRAINT IF EXISTS chk_outbox_published',
  );
  expect(runner.query.mock.calls[1][0]).toContain(
    "status::text IN ('PUBLISHED', 'SENT') AND published_at IS NOT NULL",
  );
});
