import type { MigrationInterface, QueryRunner } from 'typeorm';

export class LearningNotifications1796002000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE learning_notification_outbox (
      id uuid PRIMARY KEY, event jsonb NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "sentAt" timestamptz NULL
    )`);
    await runner.query(
      `CREATE INDEX learning_notification_pending ON learning_notification_outbox ("createdAt", id) WHERE "sentAt" IS NULL`,
    );
    // Pin the enrollment and structure needed by asynchronous assessment writes.
    await runner.query(`CREATE TABLE learning_notification_context (
      enrollment_id uuid NOT NULL, enrolled_at timestamptz NOT NULL,
      content_version integer NOT NULL, user_id uuid NOT NULL, course_id uuid NOT NULL,
      enrollment jsonb NOT NULL, structure jsonb NOT NULL,
      PRIMARY KEY (enrollment_id, enrolled_at, content_version)
    )`);
    await runner.query(
      `CREATE INDEX learning_notification_context_user_course ON learning_notification_context (user_id, course_id)`,
    );
    await runner.query(`CREATE TABLE learning_completion_notification_claims (
      enrollment_id uuid NOT NULL, enrolled_at timestamptz NOT NULL,
      content_version integer NOT NULL, generation integer NOT NULL,
      PRIMARY KEY (enrollment_id, enrolled_at, content_version, generation)
    )`);
    await runner.query(`CREATE TABLE learning_pending_completion_checks (
      event_id uuid PRIMARY KEY, user_id uuid NOT NULL, course_id uuid NOT NULL,
      graded_at timestamptz NOT NULL, quiz_id uuid NOT NULL, assessment_version integer NOT NULL
    )`);
    await runner.query(
      `CREATE INDEX learning_pending_completion_scope ON learning_pending_completion_checks (user_id, course_id, graded_at)`,
    );
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE learning_pending_completion_checks');
    await runner.query('DROP TABLE learning_completion_notification_claims');
    await runner.query('DROP TABLE learning_notification_context');
    await runner.query('DROP TABLE learning_notification_outbox');
  }
}
