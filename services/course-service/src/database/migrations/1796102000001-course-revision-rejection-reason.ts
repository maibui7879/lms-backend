import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CourseRevisionRejectionReason1796102000001 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE course_revisions ADD COLUMN "rejectionReason" text',
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(
      'ALTER TABLE course_revisions DROP COLUMN "rejectionReason"',
    );
  }
}
