import { In, LessThanOrEqual } from 'typeorm';
import type { EntityManager } from 'typeorm';
import type { EnrollmentSnapshotData } from '@lms/contracts';
import { readReportEvidence } from './report-evidence';
import { LearningResume } from '../modules/progress/entities/learning-resume.entity';
import { legacyEnrollmentStart } from '../modules/progress/repositories/progress-scope';

/** All dashboard courses share one cutoff and a constant number of DB reads. */
export async function readDashboardEvidence(
  manager: EntityManager,
  enrollments: EnrollmentSnapshotData[],
  asOf: number,
) {
  if (!enrollments.length) return [];
  const rows = await readReportEvidence(manager, enrollments, asOf, 'progress');
  const checkpoints = await manager.getRepository(LearningResume).find({
    where: {
      enrollmentId: In(enrollments.map((e) => e.enrollmentId)),
      updatedAt: LessThanOrEqual(new Date(asOf)),
    },
    order: { enrolledAt: 'DESC' },
  });
  const legacyTime = Date.parse(legacyEnrollmentStart);
  return rows.map((row) => {
    const { enrollment } = row;
    const start = Date.parse(enrollment.enrolledAt);
    const checkpoint =
      checkpoints.find(
        (r) =>
          r.enrollmentId === enrollment.enrollmentId &&
          r.contentVersion === enrollment.contentVersion &&
          r.updatedAt.getTime() <= asOf &&
          (r.enrolledAt.getTime() === start ||
            (r.enrolledAt.getTime() === legacyTime &&
              r.updatedAt.getTime() >= start)),
      ) ?? null;
    return { ...row, checkpoint };
  });
}
