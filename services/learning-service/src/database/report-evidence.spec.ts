import type { EntityManager } from 'typeorm';
import type { EnrollmentSnapshotData } from '@lms/contracts';
import { readReportEvidence } from './report-evidence';
import { ItemCompletion } from '../modules/progress/entities/item-completion.entity';
import { LessonCompletion } from '../modules/progress/entities/lesson-completion.entity';
import { AssessmentAttempt } from '../modules/progress-sync/entities/assessment-attempt.entity';
import { CourseItemMigration } from '../modules/progress/entities/course-item-migration.entity';
import { CourseSkill } from '../modules/mastery/entities/course-skill.entity';
import { legacyEnrollmentStart } from '../modules/progress/repositories/progress-scope';

describe('readReportEvidence enrollment isolation and bounded DB reads', () => {
  const enrollment: EnrollmentSnapshotData = {
    enrollmentId: 'enrollment',
    courseId: 'course',
    userId: 'user',
    contentVersion: 2,
    enrolledAt: '2026-10-01T00:00:00Z',
    status: 'ACTIVE',
  };
  const asOf = Date.parse('2026-12-01T00:00:00Z');
  function completion(
    itemId: string,
    start = enrollment.enrolledAt,
    at = '2026-11-01T00:00:00Z',
  ) {
    return {
      enrollmentId: enrollment.enrollmentId,
      contentVersion: 2,
      enrolledAt: new Date(start),
      completedAt: new Date(at),
      learningItemId: itemId,
      lessonId: itemId,
    };
  }
  function manager(data: Map<unknown, unknown[]>) {
    const getRepository = jest.fn((entity: unknown) => ({
      find: jest.fn(async () => data.get(entity) ?? []),
      findBy: jest.fn(async () => data.get(entity) ?? []),
    }));
    return {
      reader: { getRepository } as unknown as EntityManager,
      getRepository,
    };
  }
  it('uses constant query count for 105 learners and skips all queries for an empty roster', async () => {
    const { reader, getRepository } = manager(new Map());
    expect(await readReportEvidence(reader, [], asOf, 'progress')).toEqual([]);
    expect(getRepository).not.toHaveBeenCalled();
    const rows = await readReportEvidence(
      reader,
      Array.from({ length: 105 }, (_, i) => ({
        ...enrollment,
        enrollmentId: `enrollment-${i}`,
        userId: `user-${i}`,
      })),
      asOf,
      'progress',
    );
    expect(rows).toHaveLength(105);
    expect(getRepository).toHaveBeenCalledTimes(4);
  });
  it('retains eligible legacy progress, prefers current scope and excludes previous enrollment cycles/version/future rows', async () => {
    const legacy = completion('same', legacyEnrollmentStart);
    const current = completion('same');
    const data = new Map<unknown, unknown[]>([
      [
        ItemCompletion,
        [
          legacy,
          completion('old', legacyEnrollmentStart, '2026-09-30T23:59:59Z'),
          current,
          completion('cycle', '2026-09-01T00:00:00Z'),
          { ...completion('wrong-version'), contentVersion: 1 },
          completion('future', enrollment.enrolledAt, '2027-01-01T00:00:00Z'),
        ],
      ],
      [LessonCompletion, [legacy, current]],
    ]);
    const { reader } = manager(data);
    const [row] = await readReportEvidence(
      reader,
      [enrollment],
      asOf,
      'progress',
    );
    expect(row!.items).toEqual([current]);
    expect(row!.lessons).toEqual([current]);
  });
  it('does not mix attempts or skills between users and courses and excludes attempts before reenrollment', async () => {
    const attempt = {
      userId: 'user',
      courseId: 'course',
      gradedAt: new Date('2026-11-01'),
    };
    const data = new Map<unknown, unknown[]>([
      [
        AssessmentAttempt,
        [
          attempt,
          { ...attempt, userId: 'other' },
          { ...attempt, courseId: 'foreign' },
          { ...attempt, gradedAt: new Date('2026-09-01') },
        ],
      ],
      [
        CourseSkill,
        [
          { courseId: 'course', id: 'own' },
          { courseId: 'foreign', id: 'foreign' },
        ],
      ],
      [
        CourseItemMigration,
        [
          { courseId: 'course', id: 'own' },
          { courseId: 'foreign', id: 'foreign' },
        ],
      ],
    ]);
    const { reader, getRepository } = manager(data);
    const [row] = await readReportEvidence(
      reader,
      [enrollment],
      asOf,
      'skills',
    );
    expect(row!.attempts).toEqual([attempt]);
    expect(row!.skills).toEqual([{ courseId: 'course', id: 'own' }]);
    expect(row!.migrations).toEqual([{ courseId: 'course', id: 'own' }]);
    expect(row!.items).toEqual([]);
    expect(getRepository).toHaveBeenCalledTimes(3);
  });
});
