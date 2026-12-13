import type { EntityManager, EntityTarget, ObjectLiteral } from 'typeorm';
import type { EnrollmentSnapshotData } from '@lms/contracts';
import { AssessmentAttempt } from '../modules/progress-sync/entities/assessment-attempt.entity';
import { ItemCompletion } from '../modules/progress/entities/item-completion.entity';
import { LessonCompletion } from '../modules/progress/entities/lesson-completion.entity';
import { CourseItemMigration } from '../modules/progress/entities/course-item-migration.entity';
import { LearningResume } from '../modules/progress/entities/learning-resume.entity';
import { CourseSkill } from '../modules/mastery/entities/course-skill.entity';
import { scopeReportEvidence } from './report-evidence';

// One PostgreSQL statement uses one MVCC snapshot and a database-clock cutoff.
// Parameter arrays never become SQL text. TypeORM metadata restores Date/JSON values.
export async function readInstructorEvidence(
  manager: EntityManager,
  enrollments: EnrollmentSnapshotData[],
  mode: 'instructor' | 'dashboard' = 'instructor',
) {
  const [row] = await manager.query<Record<string, unknown>[]>(
    `
    WITH cutoff AS MATERIALIZED (SELECT date_trunc('milliseconds', clock_timestamp()) AS as_of)
    SELECT cutoff.as_of,
      (SELECT COALESCE(jsonb_agg(r ORDER BY r.content_version DESC, r.applied_at DESC, r.target_item_id ASC), '[]'::jsonb)
        FROM learning_course_item_migrations r
        WHERE r.course_id = ANY($1::uuid[]) AND r.applied_at <= cutoff.as_of) AS migrations,
      (SELECT COALESCE(jsonb_agg(r), '[]'::jsonb)
        FROM learning_assessment_attempts r
        WHERE r.course_id = ANY($1::uuid[]) AND r.user_id = ANY($2::uuid[]) AND r.graded_at <= cutoff.as_of) AS attempts,
      (SELECT COALESCE(jsonb_agg(r ORDER BY r.enrolled_at ASC), '[]'::jsonb)
        FROM learning_item_completions r
        WHERE r.enrollment_id = ANY($3::uuid[])) AS items,
      (SELECT COALESCE(jsonb_agg(r ORDER BY r.enrolled_at ASC), '[]'::jsonb)
        FROM learning_lesson_completions r
        WHERE r.enrollment_id = ANY($3::uuid[])) AS lessons,
      (SELECT COALESCE(jsonb_agg(r), '[]'::jsonb)
        FROM learning_course_skills r
        WHERE $4 AND r.course_id = ANY($1::uuid[])) AS skills,
      (SELECT COALESCE(jsonb_agg(r ORDER BY r.enrolled_at DESC), '[]'::jsonb)
        FROM learning_resume_checkpoints r
        WHERE NOT $4 AND r.enrollment_id = ANY($3::uuid[]) AND r.updated_at <= cutoff.as_of) AS checkpoints
    FROM cutoff
  `,
    [
      [...new Set(enrollments.map((e) => e.courseId))],
      [...new Set(enrollments.map((e) => e.userId))],
      enrollments.map((e) => e.enrollmentId),
      mode === 'instructor',
    ],
  );
  function hydrate<T extends ObjectLiteral>(
    target: EntityTarget<T>,
    key: string,
  ): T[] {
    const metadata = manager.connection.getMetadata(target);
    return (row[key] as Record<string, unknown>[]).map((raw) => {
      const entity = metadata.create() as T;
      for (const column of metadata.columns)
        column.setEntityValue(
          entity,
          manager.connection.driver.prepareHydratedValue(
            raw[column.databaseName],
            column,
          ),
        );
      return entity;
    });
  }
  const asOf = new Date(row.as_of as string).getTime();
  return {
    asOf,
    checkpoints:
      mode === 'dashboard' ? hydrate(LearningResume, 'checkpoints') : [],
    rows: scopeReportEvidence(enrollments, asOf, {
      migrations: hydrate(CourseItemMigration, 'migrations'),
      attempts: hydrate(AssessmentAttempt, 'attempts'),
      items: hydrate(ItemCompletion, 'items'),
      lessons: hydrate(LessonCompletion, 'lessons'),
      skills: hydrate(CourseSkill, 'skills'),
    }),
  };
}
