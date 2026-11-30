import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CourseReports1796102000000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE course_reports (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "courseId" uuid NOT NULL REFERENCES courses(id) ON DELETE RESTRICT,
      "reporterId" uuid NOT NULL,
      reason varchar(200) NOT NULL CHECK (length(btrim(reason)) > 0),
      description text NOT NULL DEFAULT '' CHECK (length(description) <= 5000),
      status varchar(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','IN_REVIEW','RESOLVED','DISMISSED')),
      resolution text NULL CHECK (length(resolution) <= 2000),
      "reviewedBy" uuid NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now(),
      "resolvedAt" timestamptz NULL,
      version integer NOT NULL DEFAULT 1 CHECK (version > 0),
      CONSTRAINT "CK_course_reports_terminal" CHECK (
        (status IN ('RESOLVED','DISMISSED') AND resolution IS NOT NULL AND length(btrim(resolution)) > 0 AND "reviewedBy" IS NOT NULL AND "resolvedAt" IS NOT NULL)
        OR (status IN ('PENDING','IN_REVIEW') AND "resolvedAt" IS NULL)
      )
    )`);
    await runner.query(
      `CREATE UNIQUE INDEX "UQ_course_reports_unresolved" ON course_reports ("courseId", "reporterId") WHERE status IN ('PENDING','IN_REVIEW')`,
    );
    await runner.query(
      `CREATE INDEX "IDX_course_reports_reporter" ON course_reports ("reporterId", "createdAt", id)`,
    );
    await runner.query(
      `CREATE INDEX "IDX_course_reports_queue" ON course_reports (status, "courseId", "createdAt", id)`,
    );
    await runner.query(`CREATE TABLE course_report_actions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "reportId" uuid NOT NULL REFERENCES course_reports(id) ON DELETE RESTRICT,
      "actorId" uuid NOT NULL,
      "fromStatus" varchar(20) NOT NULL,
      "toStatus" varchar(20) NOT NULL,
      resolution text NULL,
      version integer NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "UQ_course_report_actions_version" UNIQUE ("reportId", version)
    )`);
    await runner.query(`CREATE FUNCTION reject_course_report_action_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Course report actions are append-only'; END;
    $$`);
    await runner.query(
      `CREATE TRIGGER course_report_actions_append_only BEFORE UPDATE OR DELETE ON course_report_actions FOR EACH ROW EXECUTE FUNCTION reject_course_report_action_mutation()`,
    );
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE course_report_actions');
    await runner.query('DROP FUNCTION reject_course_report_action_mutation()');
    await runner.query('DROP TABLE course_reports');
  }
}
