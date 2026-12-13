import type {
  CourseLearningStructure,
  EnrollmentSnapshotData,
} from '@lms/contracts';
import { ProgressService } from './progress.service';
import { CourseClient } from '../../integrations/course.client';
import { LearningDatabase } from '../../database/learning-database';
import { readInstructorEvidence } from '../../database/instructor-evidence';
import providers from '../../../test/fixtures/learning-providers.mock.json';

jest.mock('../../database/instructor-evidence', () => ({
  readInstructorEvidence: jest.fn(),
}));
const context = {
  userId: 'teacher',
  authorization: 'Bearer a',
  requestId: 'one',
};
const enrollment = providers.course.enrollment as EnrollmentSnapshotData;
function setup() {
  const course = {
    structure: jest.fn(
      async () => providers.course.structure as CourseLearningStructure,
    ),
  };
  const database = {
    run: jest.fn(async (read: (db: unknown) => unknown) =>
      read({ manager: {} }),
    ),
  };
  type Args = ConstructorParameters<typeof ProgressService>;
  const progress = new ProgressService(
    course as unknown as CourseClient,
    {} as Args[1],
    {} as Args[2],
    {} as Args[3],
    {} as Args[4],
    {} as Args[5],
    database as unknown as LearningDatabase,
  );
  return { progress, database };
}
afterEach(() => jest.resetAllMocks());

it('INS coalesces only active evidence reads for the same session and complete enrollment scope', async () => {
  let finish!: (
    value: Awaited<ReturnType<typeof readInstructorEvidence>>,
  ) => void;
  jest.mocked(readInstructorEvidence).mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const { progress, database } = setup();
  const first = progress.reportingEvidenceBatch([enrollment], context);
  expect(
    progress.reportingEvidenceBatch([enrollment], {
      ...context,
      requestId: 'two',
    }),
  ).toBe(first);
  const otherSession = progress.reportingEvidenceBatch([enrollment], {
    ...context,
    authorization: 'Bearer b',
  });
  const reenrolled = progress.reportingEvidenceBatch(
    [{ ...enrollment, enrolledAt: '2026-12-13T00:00:00Z' }],
    context,
  );
  expect(otherSession).not.toBe(first);
  expect(reenrolled).not.toBe(first);
  expect(database.run).toHaveBeenCalledTimes(3);
  finish({ asOf: Date.now(), rows: [] });
  await Promise.all([first, otherSession, reenrolled]);
  await progress.reportingEvidenceBatch([enrollment], context);
  expect(database.run).toHaveBeenCalledTimes(4);
});

it('INS releases a rejected shared read so a later request retries PostgreSQL', async () => {
  const { progress, database } = setup();
  jest
    .mocked(readInstructorEvidence)
    .mockRejectedValueOnce(new Error('Read failed'))
    .mockResolvedValue({ asOf: Date.now(), rows: [] });
  const first = progress.reportingEvidenceBatch([enrollment], context);
  expect(progress.reportingEvidenceBatch([enrollment], context)).toBe(first);
  await expect(first).rejects.toThrow('Read failed');
  await expect(
    progress.reportingEvidenceBatch([enrollment], context),
  ).resolves.toMatchObject({ rows: [] });
  expect(database.run).toHaveBeenCalledTimes(2);
});
