import type { EntityManager } from 'typeorm';
import type { EnrollmentSnapshotData } from '@lms/contracts';
import { readInstructorEvidence } from './instructor-evidence';
import { legacyEnrollmentStart } from '../modules/progress/repositories/progress-scope';

export async function readDashboardEvidence(
  manager: EntityManager,
  enrollments: EnrollmentSnapshotData[],
) {
  if (!enrollments.length) return [];
  const { rows, checkpoints, asOf } = await readInstructorEvidence(
    manager,
    enrollments,
    'dashboard',
  );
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
