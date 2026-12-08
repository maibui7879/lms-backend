import type { QueryRunner } from 'typeorm';
import { CourseReports1796102000000 } from './1796102000000-course-reports';
import {
  CourseReport,
  CourseReportAction,
} from '../../modules/course-reports/course-report.entity';
import { databaseOptions } from '../../config';

it('registers report entities/migration and defines uniqueness and append-only history without a database', async () => {
  const options = databaseOptions({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@localhost/test',
  });
  expect(options.entities).toEqual(
    expect.arrayContaining([CourseReport, CourseReportAction]),
  );
  expect(options.migrations).toEqual(
    expect.arrayContaining([CourseReports1796102000000]),
  );
  const query = jest.fn().mockResolvedValue(undefined);
  await new CourseReports1796102000000().up({
    query,
  } as unknown as QueryRunner);
  const statements = query.mock.calls.map(([sql]) => sql).join('\n');
  expect(statements).toContain(
    'CREATE UNIQUE INDEX "UQ_course_reports_unresolved"',
  );
  expect(statements).toContain("WHERE status IN ('PENDING','IN_REVIEW')");
  expect(statements).toContain('CREATE TABLE course_report_actions');
  expect(statements).toContain(
    'BEFORE UPDATE OR DELETE ON course_report_actions',
  );
  expect(statements).toContain(
    'REFERENCES course_reports(id) ON DELETE RESTRICT',
  );
});
