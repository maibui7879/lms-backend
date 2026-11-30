import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Frozen initial schema, preceding the optional authoring-revision migration. */
export class InitQuizSchema1795999000000 implements MigrationInterface {
  name = 'InitQuizSchema1795999000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const tables = [
      'quizzes',
      'quiz_questions',
      'quiz_attempts',
      'attempt_answers',
      'idempotency_keys',
      'outbox_events',
    ];
    const existing: boolean[] = [];
    for (const table of tables)
      existing.push(await queryRunner.hasTable(table));
    // Existing installations were provisioned before migrations were supplied.
    // Adopt a complete installation without modifying its data; do not guess
    // how to repair a partially provisioned schema.
    if (existing.every(Boolean)) return;
    if (existing.some(Boolean))
      throw new Error(
        'Partial Quiz schema detected; back up and reconcile it before running migrations',
      );
    for (const [name, values] of [
      ['quiz_placement', ['LESSON', 'SECTION_END']],
      ['quiz_status', ['DRAFT', 'PUBLISHED', 'ARCHIVED']],
      ['question_type', ['SINGLE_CHOICE', 'MULTIPLE_CHOICE']],
      ['attempt_status', ['IN_PROGRESS', 'SUBMITTED', 'EXPIRED']],
      ['grading_status', ['NOT_GRADED', 'GRADED']],
      ['progress_sync_status', ['PENDING', 'SYNCED', 'FAILED']],
      ['outbox_status', ['PENDING', 'SENT', 'FAILED']],
    ] as const) {
      await queryRunner.query(
        `CREATE TYPE "${name}" AS ENUM (${values.map((value) => `'${value}'`).join(', ')})`,
      );
    }
    await queryRunner.query(`CREATE TABLE quizzes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), course_id uuid NOT NULL,
      chapter_id uuid NOT NULL, lesson_id uuid, instructor_id uuid NOT NULL,
      title text NOT NULL, placement quiz_placement NOT NULL,
      status quiz_status NOT NULL DEFAULT 'DRAFT', policy jsonb NOT NULL,
      assessment_version integer NOT NULL DEFAULT 1, version integer NOT NULL DEFAULT 1,
      "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`CREATE TABLE quiz_questions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), quiz_id uuid NOT NULL REFERENCES quizzes(id),
      type question_type NOT NULL, prompt text NOT NULL, choices jsonb NOT NULL,
      correct_choice_ids uuid[] NOT NULL, skill_ids uuid[] NOT NULL DEFAULT '{}',
      points numeric NOT NULL, explanation text, sort_order integer NOT NULL DEFAULT 0,
      version integer NOT NULL DEFAULT 1, "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`CREATE TABLE quiz_attempts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), quiz_id uuid NOT NULL REFERENCES quizzes(id),
      course_id uuid NOT NULL, user_id uuid NOT NULL, assessment_version integer NOT NULL,
      policy_snapshot jsonb NOT NULL, questions_snapshot jsonb NOT NULL,
      attempt_status attempt_status NOT NULL DEFAULT 'IN_PROGRESS',
      grading_status grading_status NOT NULL DEFAULT 'NOT_GRADED',
      score numeric, max_score numeric, passed boolean, graded_at timestamptz,
      skill_scores jsonb, progress_sync_status progress_sync_status,
      event_id uuid UNIQUE, started_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL, submitted_at timestamptz, revision integer NOT NULL DEFAULT 0
    )`);
    await queryRunner.query(`CREATE TABLE attempt_answers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), attempt_id uuid NOT NULL REFERENCES quiz_attempts(id),
      question_id uuid NOT NULL REFERENCES quiz_questions(id), quiz_id uuid NOT NULL,
      selected_choice_ids uuid[] NOT NULL DEFAULT '{}', points_awarded numeric,
      is_correct boolean, updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`CREATE TABLE idempotency_keys (
      idempotency_key varchar NOT NULL, user_id uuid NOT NULL, operation text NOT NULL,
      resource_id uuid, request_hash text NOT NULL, response_status integer,
      response_body jsonb, created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
      PRIMARY KEY (idempotency_key, user_id, operation)
    )`);
    await queryRunner.query(`CREATE TABLE outbox_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), aggregate_type text NOT NULL,
      aggregate_id uuid NOT NULL, event_type text NOT NULL, routing_key text NOT NULL,
      event_version integer NOT NULL DEFAULT 1, producer text NOT NULL DEFAULT 'quiz-service',
      correlation_id text NOT NULL, payload jsonb NOT NULL,
      status outbox_status NOT NULL DEFAULT 'PENDING', retry_count integer NOT NULL DEFAULT 0,
      last_error text, occurred_at timestamptz NOT NULL DEFAULT now(), published_at timestamptz
    )`);
    await queryRunner.query(
      'CREATE INDEX quiz_questions_order_idx ON quiz_questions(quiz_id, sort_order, id)',
    );
    await queryRunner.query(
      'CREATE INDEX quiz_attempts_owner_idx ON quiz_attempts(user_id, quiz_id, assessment_version)',
    );
    await queryRunner.query(
      'CREATE INDEX quiz_attempts_expiry_idx ON quiz_attempts(attempt_status, expires_at)',
    );
    await queryRunner.query(
      'CREATE INDEX attempt_answers_attempt_idx ON attempt_answers(attempt_id)',
    );
    await queryRunner.query(
      'CREATE INDEX quiz_outbox_pending_idx ON outbox_events(status, routing_key, occurred_at)',
    );
  }

  async down(): Promise<void> {
    // This migration can also adopt an existing DB. Never drop pre-existing
    // user data on rollback merely because its migration history was missing.
    throw new Error(
      'Initial Quiz schema rollback requires an explicit database backup/restore procedure',
    );
  }
}
