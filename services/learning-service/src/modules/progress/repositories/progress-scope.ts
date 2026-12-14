import type { EnrollmentSnapshotData } from '@lms/contracts';
import { Raw } from 'typeorm';

export type ProgressEnrollment = Pick<
  EnrollmentSnapshotData,
  'enrollmentId' | 'contentVersion' | 'enrolledAt'
>;

export const legacyEnrollmentStart = '0001-01-01T00:00:00Z';

export function progressScope({
  enrollmentId,
  contentVersion,
  enrolledAt,
}: ProgressEnrollment) {
  return { enrollmentId, contentVersion, enrolledAt: new Date(enrolledAt) };
}

export function legacyProgressScope(
  scope: Omit<ReturnType<typeof progressScope>, 'enrolledAt'>,
) {
  // Bind the sentinel as ISO text. A Date from year 0001 can acquire a
  // historical local timezone offset (including seconds) in pg serialization.
  return {
    ...scope,
    enrolledAt: Raw<Date>((column) => `${column} = :legacyEnrollmentStart`, {
      legacyEnrollmentStart,
    }),
  };
}
