import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Preserve legacy PUBLISHED rows while allowing confirmed SENT rows. */
export class ReconcileOutboxPublishedConstraint1796101000001 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE outbox_events DROP CONSTRAINT IF EXISTS chk_outbox_published',
    );
    await runner.query(`ALTER TABLE outbox_events ADD CONSTRAINT chk_outbox_published CHECK (
      (status::text IN ('PUBLISHED', 'SENT') AND published_at IS NOT NULL)
      OR (status::text NOT IN ('PUBLISHED', 'SENT') AND published_at IS NULL)
    )`);
  }
  async down(): Promise<void> {
    throw new Error(
      'Restore the legacy status constraint only after reviewing SENT event data',
    );
  }
}
