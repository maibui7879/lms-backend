import { In, LessThanOrEqual } from 'typeorm';
import type { EntityManager } from 'typeorm';
import type { EnrollmentSnapshotData } from '@lms/contracts';
import { AssessmentAttempt } from '../modules/progress-sync/entities/assessment-attempt.entity';
import { ItemCompletion } from '../modules/progress/entities/item-completion.entity';
import { LessonCompletion } from '../modules/progress/entities/lesson-completion.entity';
import { CourseItemMigration } from '../modules/progress/entities/course-item-migration.entity';
import { CourseSkill } from '../modules/mastery/entities/course-skill.entity';
import { legacyEnrollmentStart } from '../modules/progress/repositories/progress-scope';

/** Read one report cohort in one database snapshot instead of N transactions. */
export async function readReportEvidence(
  manager: EntityManager,
  enrollments: EnrollmentSnapshotData[],
  asOf: number,
  kind: 'progress' | 'skills' | 'recommendations',
) {
  const enrollmentIds = enrollments.map((e) => e.enrollmentId);
  const courseIds = [...new Set(enrollments.map((e) => e.courseId))];
  const userIds = [...new Set(enrollments.map((e) => e.userId))];
  if (!enrollments.length) return [];
  const migrations = await manager.getRepository(CourseItemMigration).find({
    where: {
      courseId: In(courseIds),
      appliedAt: LessThanOrEqual(new Date(asOf)),
    },
    order: { contentVersion: 'DESC', appliedAt: 'DESC', targetItemId: 'ASC' },
  });
  const attempts = await manager.getRepository(AssessmentAttempt).findBy({
    courseId: In(courseIds),
    userId: In(userIds),
    gradedAt: LessThanOrEqual(new Date(asOf)),
  });
  const items =
    kind !== 'skills'
      ? await manager.getRepository(ItemCompletion).find({
          where: { enrollmentId: In(enrollmentIds) },
          order: { enrolledAt: 'ASC' },
        })
      : [];
  const lessons =
    kind === 'progress'
      ? await manager.getRepository(LessonCompletion).find({
          where: { enrollmentId: In(enrollmentIds) },
          order: { enrolledAt: 'ASC' },
        })
      : [];
  const skills =
    kind !== 'progress'
      ? await manager
          .getRepository(CourseSkill)
          .findBy({ courseId: In(courseIds) })
      : [];
  return scopeReportEvidence(enrollments, asOf, {
    migrations,
    attempts,
    items,
    lessons,
    skills,
  });
}

export function scopeReportEvidence(
  enrollments: EnrollmentSnapshotData[],
  asOf: number,
  {
    migrations,
    attempts,
    items,
    lessons,
    skills,
  }: {
    migrations: CourseItemMigration[];
    attempts: AssessmentAttempt[];
    items: ItemCompletion[];
    lessons: LessonCompletion[];
    skills: CourseSkill[];
  },
) {
  const legacyTime = Date.parse(legacyEnrollmentStart);
  function scoped<
    T extends {
      enrollmentId: string;
      contentVersion: number;
      enrolledAt: Date;
      completedAt: Date;
    },
  >(rows: T[], enrollment: EnrollmentSnapshotData, key: (row: T) => string) {
    const start = Date.parse(enrollment.enrolledAt);
    // Current-scope rows take precedence over eligible legacy rows, exactly as the repositories do.
    const matching = rows.filter(
      (r) =>
        r.enrollmentId === enrollment.enrollmentId &&
        r.contentVersion === enrollment.contentVersion &&
        (r.enrolledAt.getTime() === start ||
          (r.enrolledAt.getTime() === legacyTime &&
            r.completedAt.getTime() >= start)),
    );
    return [...new Map(matching.map((r) => [key(r), r])).values()].filter(
      (r) => r.completedAt.getTime() <= asOf,
    );
  }
  return enrollments.map((enrollment) => ({
    enrollment,
    migrations: migrations.filter((r) => r.courseId === enrollment.courseId),
    attempts: attempts.filter(
      (r) =>
        r.courseId === enrollment.courseId &&
        r.userId === enrollment.userId &&
        r.gradedAt.getTime() >= Date.parse(enrollment.enrolledAt),
    ),
    items: scoped(items, enrollment, (r) => r.learningItemId),
    lessons: scoped(lessons, enrollment, (r) => r.lessonId),
    skills: skills.filter((r) => r.courseId === enrollment.courseId),
  }));
}
