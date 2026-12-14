import type { EntityManager } from 'typeorm';
import type { EnrollmentSnapshotData } from '@lms/contracts';
import { readDashboardEvidence } from './dashboard-evidence';
import { LearningResume } from '../modules/progress/entities/learning-resume.entity';
import { legacyEnrollmentStart } from '../modules/progress/repositories/progress-scope';

describe('PRG-05 batched dashboard evidence', () => {
  const enrollment: EnrollmentSnapshotData = {
    enrollmentId: 'enrollment',
    courseId: 'course',
    userId: 'user',
    contentVersion: 2,
    enrolledAt: '2026-10-01T00:00:00Z',
    status: 'ACTIVE',
  };
  const asOf = Date.parse('2026-12-02T00:00:00Z');
  function checkpoint(overrides: Partial<LearningResume> = {}): LearningResume {
    return {
      enrollmentId: enrollment.enrollmentId,
      contentVersion: 2,
      enrolledAt: new Date(enrollment.enrolledAt),
      lessonId: 'lesson',
      learningItemId: 'item',
      positionSeconds: 125,
      updatedAt: new Date('2026-11-01'),
      revision: 1,
      ...overrides,
    };
  }
  function manager(checkpoints: LearningResume[]) {
    const query = jest.fn(async () => [
      {
        as_of: new Date(asOf),
        migrations: [],
        attempts: [],
        items: [],
        lessons: [],
        skills: [],
        checkpoints: checkpoints
          .toSorted((a, b) => b.enrolledAt.getTime() - a.enrolledAt.getTime())
          .map((row) => Object.values(row)),
      },
    ]);
    const connection = {
      getMetadata: () => ({
        create: () => ({}),
        columns: Object.keys(checkpoint()).map((key) => ({
          databaseName: key,
          setEntityValue: (obj: Record<string, unknown>, value: unknown) => {
            obj[key] = value;
          },
        })),
      }),
      driver: {
        escape: (name: string) => `"${name}"`,
        prepareHydratedValue: (value: unknown) => value,
      },
    };
    return { reader: { query, connection } as unknown as EntityManager, query };
  }
  it('does no DB reads when there are no enrollments', async () => {
    const { reader, query } = manager([]);
    expect(await readDashboardEvidence(reader, [])).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });
  it('uses one PostgreSQL statement for 105 courses', async () => {
    const { reader, query } = manager([]);
    const rows = await readDashboardEvidence(
      reader,
      Array.from({ length: 105 }, (_, i) => ({
        ...enrollment,
        courseId: `course-${i}`,
        enrollmentId: `enrollment-${i}`,
      })),
    );
    expect(rows).toHaveLength(105);
    expect(query).toHaveBeenCalledTimes(1);
  });
  it('prefers the current enrollment checkpoint over a valid legacy checkpoint', async () => {
    const current = checkpoint({ revision: 3 });
    const { reader, query } = manager([
      checkpoint({ enrolledAt: new Date(legacyEnrollmentStart) }),
      current,
    ]);
    const [row] = await readDashboardEvidence(reader, [enrollment]);
    expect(row!.checkpoint).toEqual(current);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('ORDER BY r.enrolled_at DESC'),
      [
        [enrollment.courseId],
        [enrollment.userId],
        [enrollment.enrollmentId],
        false,
      ],
    );
  });
  it('retains an eligible legacy checkpoint if no current checkpoint exists', async () => {
    const legacy = checkpoint({ enrolledAt: new Date(legacyEnrollmentStart) });
    const { reader } = manager([legacy]);
    expect(
      (await readDashboardEvidence(reader, [enrollment]))[0]!.checkpoint,
    ).toEqual(legacy);
  });
  it.each([
    'other enrollment',
    'other version',
    'previous cycle',
    'pre-enrollment legacy',
    'future',
  ])('ignores checkpoint from %s', async (kind) => {
    const invalid = checkpoint();
    if (kind === 'other enrollment') invalid.enrollmentId = 'other';
    if (kind === 'other version') invalid.contentVersion = 1;
    if (kind === 'previous cycle') invalid.enrolledAt = new Date('2026-09-01');
    if (kind === 'pre-enrollment legacy') {
      invalid.enrolledAt = new Date(legacyEnrollmentStart);
      invalid.updatedAt = new Date('2026-09-30');
    }
    if (kind === 'future') invalid.updatedAt = new Date('2027-01-01');
    const { reader } = manager([invalid]);
    expect(
      (await readDashboardEvidence(reader, [enrollment]))[0]!.checkpoint,
    ).toBeNull();
  });
});
