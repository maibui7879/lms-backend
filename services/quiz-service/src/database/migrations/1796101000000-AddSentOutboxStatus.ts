import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Older databases used PUBLISHED; the confirmed publisher now writes SENT. */
export class AddSentOutboxStatus1796101000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      `ALTER TYPE outbox_status ADD VALUE IF NOT EXISTS 'SENT'`,
    );
  }
  async down(): Promise<void> {
    throw new Error(
      'Removing a PostgreSQL enum value requires a reviewed data migration; SENT events must be preserved',
    );
  }
}
