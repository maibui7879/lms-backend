import type {
  CourseLearningStructure,
  EnrollmentSnapshotData,
} from '@lms/contracts';

interface CourseContent {
  enrollment: EnrollmentSnapshotData;
  rawStructure: CourseLearningStructure;
}

/** Read at most four snapshots ahead, preserving enrollment/error order. */
export async function* courseContentSearch(
  enrollments: AsyncIterable<EnrollmentSnapshotData>,
  load: (
    enrollment: EnrollmentSnapshotData,
  ) => Promise<CourseLearningStructure>,
): AsyncGenerator<CourseContent> {
  const iterator = enrollments[Symbol.asyncIterator]();
  try {
    let exhausted = false;
    while (!exhausted) {
      const batch: Promise<PromiseSettledResult<CourseContent>>[] = [];
      let enumerationFailure: { error: unknown } | undefined;
      for (let index = 0; index < 4; index++) {
        let entry: IteratorResult<EnrollmentSnapshotData>;
        try {
          entry = await iterator.next();
        } catch (error) {
          enumerationFailure = { error };
          break;
        }
        if (entry.done) {
          exhausted = true;
          break;
        }
        const enrollment = entry.value;
        // Handle rejection immediately, including work after an early match.
        batch.push(
          Promise.resolve()
            .then(() => load(enrollment))
            .then(
              (rawStructure) => ({
                status: 'fulfilled' as const,
                value: { enrollment, rawStructure },
              }),
              (reason: unknown) => ({ status: 'rejected' as const, reason }),
            ),
        );
      }
      for (const pending of batch) {
        const result = await pending;
        if (result.status === 'rejected') throw result.reason;
        yield result.value;
      }
      if (enumerationFailure) throw enumerationFailure.error;
    }
  } finally {
    await iterator.return?.();
  }
}
