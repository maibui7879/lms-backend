import { Injectable } from '@nestjs/common';
import { MoreThanOrEqual } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { LearningDatabase } from '../../../database/learning-database';
import { ItemCompletion } from '../entities/item-completion.entity';
import { checkCourseMutation } from '../../../database/course-migration-lock';
import type { CourseMutationVersion } from '../../../database/course-migration-lock';
import {
  legacyEnrollmentStart,
  legacyProgressScope,
  progressScope,
} from './progress-scope';
import type { ProgressEnrollment } from './progress-scope';

@Injectable()
export class ItemCompletionsRepository {
  constructor(private readonly database: LearningDatabase) {}

  async list(
    enrollment: ProgressEnrollment,
    manager?: EntityManager,
  ): Promise<ItemCompletion[]> {
    const scope = progressScope(enrollment);
    const legacy = {
      ...legacyProgressScope(scope),
      completedAt: MoreThanOrEqual(scope.enrolledAt),
    };
    const read = async (reader: EntityManager) => {
      const rows = await reader.getRepository(ItemCompletion).find({
        where: [legacy, scope],
        order: { enrolledAt: 'ASC' },
      });
      return [
        ...new Map(rows.map((row) => [row.learningItemId, row])).values(),
      ];
    };
    return manager
      ? read(manager)
      : this.database.run((db) => read(db.manager));
  }

  async complete(
    enrollment: ProgressEnrollment,
    learningItemId: string,
    version: CourseMutationVersion,
    observe?: (
      manager: EntityManager,
    ) => Promise<(saved: ItemCompletion) => Promise<void>>,
  ): Promise<ItemCompletion> {
    const scope = progressScope(enrollment);
    const key = { ...scope, learningItemId };
    return this.database.run((database) =>
      database.transaction(async (manager) => {
        await checkCourseMutation(manager, version);
        const afterMutation = await observe?.(manager);
        const repository = manager.getRepository(ItemCompletion);
        await manager.query(
          `UPDATE learning_item_completions AS legacy SET enrolled_at = $3
           WHERE legacy.enrollment_id = $1 AND legacy.content_version = $2
             AND legacy.learning_item_id = $4 AND legacy.enrolled_at = $5
             AND legacy.completed_at >= $3
             AND NOT EXISTS (SELECT 1 FROM learning_item_completions AS current
               WHERE current.enrollment_id = $1 AND current.content_version = $2
                 AND current.enrolled_at = $3 AND current.learning_item_id = $4)`,
          [
            scope.enrollmentId,
            scope.contentVersion,
            scope.enrolledAt,
            learningItemId,
            legacyEnrollmentStart,
          ],
        );
        const [written] = await manager.query<ItemCompletion[]>(
          `
        INSERT INTO learning_item_completions
          (enrollment_id, content_version, enrolled_at, learning_item_id, migration_count)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (enrollment_id, content_version, enrolled_at, learning_item_id) DO UPDATE
          SET status = 'COMPLETED', invalidated_at = NULL,
              invalidation_reason = NULL, completed_at = CURRENT_TIMESTAMP,
              migration_count = EXCLUDED.migration_count
          WHERE learning_item_completions.status <> 'COMPLETED'
        RETURNING enrollment_id AS "enrollmentId", content_version AS "contentVersion",
          enrolled_at AS "enrolledAt", learning_item_id AS "learningItemId",
          completed_at AS "completedAt", status, migration_count AS "migrationCount",
          invalidated_at AS "invalidatedAt", invalidation_reason AS "invalidationReason"
      `,
          [
            scope.enrollmentId,
            scope.contentVersion,
            scope.enrolledAt,
            learningItemId,
            version.migrationCount,
          ],
        );
        const saved = written ?? (await repository.findOneByOrFail(key));
        await afterMutation?.(saved);
        return saved;
      }),
    );
  }
}
