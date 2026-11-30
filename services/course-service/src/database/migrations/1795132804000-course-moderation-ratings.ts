import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CourseModerationRatings1795132804000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      `ALTER TABLE courses ADD COLUMN "moderationStatus" varchar(20) NOT NULL DEFAULT 'ACTIVE' CHECK ("moderationStatus" IN ('ACTIVE', 'SUSPENDED'))`,
    );
    await runner.query(
      `CREATE INDEX "IDX_courses_public_moderation" ON courses (status, "moderationStatus")`,
    );
    await runner.query(`CREATE TABLE learner_course_reviews (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "courseId" uuid NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
      "userId" uuid NOT NULL,
      rating integer NOT NULL CHECK (rating BETWEEN 1 AND 5),
      comment text NOT NULL DEFAULT '' CHECK (length(comment) <= 5000),
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "UQ_learner_course_review" UNIQUE ("courseId", "userId")
    )`);
    await runner.query(`CREATE TABLE course_moderation_audit (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "targetId" uuid NOT NULL,
      "actorId" uuid NOT NULL,
      action varchar(30) NOT NULL,
      reason text NOT NULL,
      "previousStatus" varchar(20) NOT NULL,
      status varchar(20) NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await runner.query(
      `CREATE INDEX "IDX_course_moderation_audit_target" ON course_moderation_audit ("targetId", "createdAt")`,
    );
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE course_moderation_audit');
    await runner.query('DROP TABLE learner_course_reviews');
    await runner.query('DROP INDEX "IDX_courses_public_moderation"');
    await runner.query('ALTER TABLE courses DROP COLUMN "moderationStatus"');
  }
}
