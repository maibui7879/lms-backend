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
    const find = jest.fn(async () =>
      checkpoints.toSorted(
        (a, b) => b.enrolledAt.getTime() - a.enrolledAt.getTime(),
      ),
    );
    const getRepository = jest.fn((entity: unknown) =>
      entity === LearningResume
        ? { find }
        : { find: async () => [], findBy: async () => [] },
    );
    return {
      reader: { getRepository } as unknown as EntityManager,
      getRepository,
      find,
    };
  }
  it('does no DB reads when there are no enrollments', async () => {
    const { reader, getRepository } = manager([]);
    expect(await readDashboardEvidence(reader, [], asOf)).toEqual([]);
    expect(getRepository).not.toHaveBeenCalled();
  });
  it('uses five evidence reads for 105 courses rather than five per course', async () => {
    const { reader, getRepository } = manager([]);
    const rows = await readDashboardEvidence(
      reader,
      Array.from({ length: 105 }, (_, i) => ({
        ...enrollment,
        courseId: `course-${i}`,
        enrollmentId: `enrollment-${i}`,
      })),
      asOf,
    );
    expect(rows).toHaveLength(105);
    expect(getRepository).toHaveBeenCalledTimes(5);
  });
  it('prefers the current enrollment checkpoint over a valid legacy checkpoint', async () => {
    const current = checkpoint({ revision: 3 });
    const { reader, find } = manager([
      checkpoint({ enrolledAt: new Date(legacyEnrollmentStart) }),
      current,
    ]);
    const [row] = await readDashboardEvidence(reader, [enrollment], asOf);
    expect(row!.checkpoint).toBe(current);
    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({ order: { enrolledAt: 'DESC' } }),
    );
  });
  it('retains an eligible legacy checkpoint if no current checkpoint exists', async () => {
    const legacy = checkpoint({ enrolledAt: new Date(legacyEnrollmentStart) });
    const { reader } = manager([legacy]);
    expect(
      (await readDashboardEvidence(reader, [enrollment], asOf))[0]!.checkpoint,
    ).toBe(legacy);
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
      (await readDashboardEvidence(reader, [enrollment], asOf))[0]!.checkpoint,
    ).toBeNull();
  });
});
