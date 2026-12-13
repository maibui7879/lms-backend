import { Injectable } from '@nestjs/common';
import { MoreThanOrEqual } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { LearningDatabase } from '../../../database/learning-database';
import { LessonCompletion } from '../entities/lesson-completion.entity';
import { checkCourseMutation } from '../../../database/course-migration-lock';
import type { CourseMutationVersion } from '../../../database/course-migration-lock';
import {
  legacyEnrollmentStart,
  legacyProgressScope,
  progressScope,
} from './progress-scope';
import type { ProgressEnrollment } from './progress-scope';

function legacyLessonScope(scope: ReturnType<typeof progressScope>) {
  return {
    ...legacyProgressScope(scope),
    completedAt: MoreThanOrEqual(scope.enrolledAt),
  };
}

@Injectable()
export class LessonCompletionsRepository {
  constructor(private readonly database: LearningDatabase) {}

  list(enrollment: ProgressEnrollment, manager?: EntityManager) {
    const scope = progressScope(enrollment);
    const read = async (reader: EntityManager) => {
      const rows = await reader.getRepository(LessonCompletion).find({
        where: [legacyLessonScope(scope), scope],
        order: { enrolledAt: 'ASC' },
      });
      return [...new Map(rows.map((row) => [row.lessonId, row])).values()];
    };
    return manager
      ? read(manager)
      : this.database.run((db) => read(db.manager));
  }

  find(enrollment: ProgressEnrollment, lessonId: string) {
    const scope = progressScope(enrollment);
    return this.database.run((database) =>
      database.getRepository(LessonCompletion).findOne({
        where: [
          { ...scope, lessonId },
          { ...legacyLessonScope(scope), lessonId },
        ],
        order: { enrolledAt: 'DESC' },
      }),
    );
  }

  async complete(
    enrollment: ProgressEnrollment,
    lessonId: string,
    version: CourseMutationVersion,
    requiredGeneration = 0,
    observe?: (
      manager: EntityManager,
    ) => Promise<(saved: LessonCompletion) => Promise<void>>,
  ) {
    const scope = progressScope(enrollment);
    const key = { ...scope, lessonId };
    return this.database.run((database) =>
      database.transaction(async (manager) => {
        await checkCourseMutation(manager, version);
        const afterMutation = await observe?.(manager);
        const repository = manager.getRepository(LessonCompletion);
        await manager.query(
          `UPDATE learning_lesson_completions AS legacy SET enrolled_at = $3
           WHERE legacy.enrollment_id = $1 AND legacy.content_version = $2
             AND legacy.lesson_id = $4 AND legacy.enrolled_at = $5
             AND legacy.completed_at >= $3
             AND NOT EXISTS (SELECT 1 FROM learning_lesson_completions AS current
               WHERE current.enrollment_id = $1 AND current.content_version = $2
                 AND current.enrolled_at = $3 AND current.lesson_id = $4)`,
          [
            scope.enrollmentId,
            scope.contentVersion,
            scope.enrolledAt,
            lessonId,
            legacyEnrollmentStart,
          ],
        );
        const [written] = await manager.query<LessonCompletion[]>(
          `INSERT INTO learning_lesson_completions
             (enrollment_id, content_version, enrolled_at, lesson_id, migration_count)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (enrollment_id, content_version, enrolled_at, lesson_id) DO UPDATE
             SET completed_at = CURRENT_TIMESTAMP, migration_count = EXCLUDED.migration_count
             WHERE learning_lesson_completions.migration_count < $6
           RETURNING enrollment_id AS "enrollmentId", content_version AS "contentVersion",
             enrolled_at AS "enrolledAt", lesson_id AS "lessonId",
             completed_at AS "completedAt", migration_count AS "migrationCount"`,
          [
            scope.enrollmentId,
            scope.contentVersion,
            scope.enrolledAt,
            lessonId,
            version.migrationCount,
            requiredGeneration,
          ],
        );
        const saved = written ?? (await repository.findOneByOrFail(key));
        await afterMutation?.(saved);
        return saved;
      }),
    );
  }
}
