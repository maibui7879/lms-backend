import type { MigrationInterface, QueryRunner } from 'typeorm';

export class GeneralNotifications1796100000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE notification.notifications ALTER COLUMN "courseId" DROP NOT NULL',
    );
    await runner.query(
      'ALTER TABLE notification.notifications ADD COLUMN "resourceId" uuid NULL',
    );
  }
  async down(runner: QueryRunner): Promise<void> {
    // Rollback must not delete non-course notifications to restore an old schema.
    const rows = (await runner.query(
      'SELECT 1 FROM notification.notifications WHERE "courseId" IS NULL LIMIT 1',
    )) as unknown[];
    if (rows.length)
      throw new Error(
        'Cannot restore course-only notifications while non-course rows exist',
      );
    await runner.query(
      'ALTER TABLE notification.notifications ALTER COLUMN "courseId" SET NOT NULL',
    );
    await runner.query(
      'ALTER TABLE notification.notifications DROP COLUMN "resourceId"',
    );
  }
}
