import type { MigrationInterface, QueryRunner } from 'typeorm';
export class AddNotificationOutbox1796001000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "notification_outbox" (
      "id" uuid PRIMARY KEY, "event" jsonb NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now(), "sentAt" timestamptz NULL
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_notification_outbox_pending" ON "notification_outbox" ("createdAt", "id") WHERE "sentAt" IS NULL`,
    );
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE "notification_outbox"');
  }
}
