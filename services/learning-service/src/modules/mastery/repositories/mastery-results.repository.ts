import { Injectable } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import type {
  EnrollmentSnapshotData,
  MasteryData,
  MasteryHistoryPoint,
  PageQuery,
  PageData,
} from '@lms/contracts';
import type { EntityManager } from 'typeorm';
import { LearningDatabase } from '../../../database/learning-database';
import { MasteryCurrent } from '../entities/mastery-current.entity';
import { MasterySnapshot } from '../entities/mastery-snapshot.entity';

function enrollmentKey({
  enrollmentId,
  enrolledAt,
  contentVersion,
}: EnrollmentSnapshotData) {
  return { enrollmentId, enrolledAt: new Date(enrolledAt), contentVersion };
}

export function masteryAttemptKey({
  attemptId,
  assessmentVersion,
}: Pick<MasteryHistoryPoint, 'attemptId' | 'assessmentVersion'>) {
  return `${attemptId}:${assessmentVersion}`;
}

@Injectable()
export class MasteryResultsRepository {
  constructor(private readonly database: LearningDatabase) {}

  refresh<T>(
    enrollment: EnrollmentSnapshotData,
    operation: (manager: EntityManager) => Promise<T>,
  ) {
    return this.database.run((database) =>
      database.transaction(async (manager) => {
        // Serialize refreshes for one enrollment so a stale refresh cannot overwrite the newer result.
        await manager.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`mastery:${enrollment.enrollmentId}`],
        );
        return operation(manager);
      }),
    );
  }

  async saveCurrent(
    manager: EntityManager,
    enrollment: EnrollmentSnapshotData,
    summary: Omit<MasteryData, 'updatedAt'>,
    previous: MasteryData | null,
  ): Promise<MasteryData> {
    const repository = manager.getRepository(MasteryCurrent);
    const key = enrollmentKey(enrollment);
    let timestamp = Date.now();
    if (previous) {
      const { updatedAt, ...previousSummary } = previous;
      if (isDeepStrictEqual(previousSummary, summary)) return previous;
      timestamp = Math.max(timestamp, Date.parse(updatedAt) + 1);
    }
    const data = { ...summary, updatedAt: new Date(timestamp).toISOString() };
    await repository.upsert(
      {
        ...key,
        courseId: enrollment.courseId,
        userId: enrollment.userId,
        data,
      },
      ['enrollmentId', 'enrolledAt', 'contentVersion'],
    );
    return data;
  }

  async readState(manager: EntityManager, enrollment: EnrollmentSnapshotData) {
    const { enrollmentId, enrolledAt, contentVersion } =
      enrollmentKey(enrollment);
    const [row] = await manager.query<
      { previous: MasteryData | null; keys: string[] }[]
    >(
      `SELECT (SELECT data FROM learning_mastery_current
        WHERE enrollment_id=$1 AND enrolled_at=$2 AND content_version=$3) AS previous,
        ARRAY(SELECT attempt_id::text || ':' || assessment_version FROM learning_mastery_snapshots
        WHERE enrollment_id=$1 AND enrolled_at=$2 AND content_version=$3) AS keys`,
      [enrollmentId, enrolledAt, contentVersion],
    );
    return { previous: row.previous, existing: new Set(row.keys) };
  }

  async saveSnapshots(
    manager: EntityManager,
    enrollment: EnrollmentSnapshotData,
    points: MasteryHistoryPoint[],
  ) {
    const repository = manager.getRepository(MasterySnapshot);
    const key = enrollmentKey(enrollment);
    for (let start = 0; start < points.length; start += 200) {
      await repository
        .createQueryBuilder()
        .insert()
        .values(
          points.slice(start, start + 200).map((point) => ({
            ...key,
            attemptId: point.attemptId,
            assessmentVersion: point.assessmentVersion,
            effectiveAt: new Date(point.effectiveAt),
            gradedAt: new Date(point.gradedAt),
            data: point,
          })),
        )
        .orIgnore()
        .execute();
    }
  }

  async history(
    manager: EntityManager,
    enrollment: EnrollmentSnapshotData,
    { page, limit }: Required<PageQuery>,
  ): Promise<PageData<MasteryHistoryPoint>> {
    const { enrollmentId, enrolledAt, contentVersion } =
      enrollmentKey(enrollment);
    // One snapshot for both the count and the page, even past the last row.
    const [row] = await manager.query<
      { total: number; items: MasteryHistoryPoint[] }[]
    >(
      `WITH visible AS NOT MATERIALIZED (
         SELECT data,effective_at,graded_at,attempt_id,assessment_version
         FROM learning_mastery_snapshots
         WHERE enrollment_id=$1 AND enrolled_at=$2 AND content_version=$3
           AND effective_at <= statement_timestamp()
       )
       SELECT (SELECT count(*)::int FROM visible) AS total,
         ARRAY(SELECT data FROM visible
           ORDER BY effective_at DESC,graded_at DESC,attempt_id DESC,assessment_version DESC
           LIMIT $4 OFFSET $5) AS items`,
      [enrollmentId, enrolledAt, contentVersion, limit, (page - 1) * limit],
    );
    return { page, limit, total: row.total, items: row.items };
  }
}
