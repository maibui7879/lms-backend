import type {
  AuthUser,
  EnrollmentSnapshotData,
  SkillMasteryData,
} from '@lms/contracts';
import { ProgressService } from '../progress/progress.service';
import { RecommendationsService } from './recommendations.service';

const student: AuthUser = {
  id: 'learner',
  email: 'learner@example.test',
  role: 'STUDENT',
  status: 'ACTIVE',
};
const context = {
  userId: student.id,
  authorization: 'Bearer test-session',
  requestId: 'recommendations-performance',
};
const asOf = Date.parse('2026-12-08T12:00:00Z');

function fixture(count = 9) {
  let active = 0;
  let maximum = 0;
  const enrollments = Array.from({ length: count }, (_, index) => ({
    courseId: `course-${index + 1}`,
    userId: student.id,
    enrollmentId: `enrollment-${index + 1}`,
    enrolledAt: '2026-01-01T00:00:00Z',
    contentVersion: 1,
    status: 'ACTIVE',
  }));
  const course = {
    enrollments: jest.fn(async function* () {
      yield* enrollments;
    }),
    structure: jest.fn(async (enrollment: EnrollmentSnapshotData) => ({
      courseId: enrollment.courseId,
    })),
    structures: jest.fn(async (batch: EnrollmentSnapshotData[]) => {
      active++;
      maximum = Math.max(maximum, active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return batch.map(({ courseId, contentVersion }) => ({
        outline: { courseId, contentVersion },
        completionPolicy: { courseId, contentVersion },
      }));
    }),
  };
  const mastery = {
    recommendationEvidenceFromRows: jest.fn(
      (
        enrollment: EnrollmentSnapshotData,
        _structure: unknown,
        _migrations: unknown[],
      ) => {
        const index = Number(enrollment.courseId.split('-')[1]);
        return {
          skills: [
            {
              skillId: 'skill',
              skillName: 'Kỹ năng',
              scorePercent: 40 - index,
              evidenceCount: 2,
              questionCount: 5,
              level: 'BEGINNER',
            },
          ] as SkillMasteryData[],
          activeSkills: new Map([['skill', 'Kỹ năng']]),
          history: [],
        };
      },
    ),
  };
  const loader = new ProgressService(
    course as never,
    null as never,
    null as never,
    null as never,
    null as never,
    null as never,
    null as never,
  );
  const progress = {
    loadPinnedStructures: loader.loadPinnedStructures.bind(loader),
    recommendableContentFromRows: jest.fn(
      (enrollment: EnrollmentSnapshotData) => ({
        lessons: [
          {
            id: `lesson-${enrollment.courseId}`,
            title: 'Bài ôn tập',
            skillIds: ['skill'],
          },
        ],
        lessonOrders: new Map([[`lesson-${enrollment.courseId}`, 0]]),
        quizzes: [],
      }),
    ),
  };
  const quiz = { recommendationContext: jest.fn() };
  const prerequisites = { list: jest.fn(async () => []) };
  const manager = {
    getRepository: jest.fn(() => ({
      find: async () => [],
      findBy: async () => [],
    })),
  };
  const database = {
    readSnapshot: jest.fn(
      async (read: (manager: unknown, asOf: number) => unknown) =>
        read(manager, asOf),
    ),
  };
  const service = new RecommendationsService(
    course as never,
    mastery as never,
    progress as never,
    quiz as never,
    prerequisites as never,
    database as never,
  );
  return {
    service,
    course,
    mastery,
    progress,
    database,
    maximum: () => maximum,
  };
}

describe('ADP-02/03 bounded recommendation processing', () => {
  it('ranks all courses before pagination, including the last batch', async () => {
    const f = fixture();
    const result = await f.service.list(student, context, {
      page: 2,
      limit: 3,
    });
    expect(result).toMatchObject({ page: 2, limit: 3, total: 9 });
    expect(result.items.map((item) => item.courseId)).toEqual([
      'course-6',
      'course-5',
      'course-4',
    ]);
    expect(f.course.structure).not.toHaveBeenCalled();
    expect(f.course.structures).toHaveBeenCalledTimes(1);
    expect(f.course.structures.mock.calls[0]![0]).toHaveLength(9);
    expect(f.database.readSnapshot).toHaveBeenCalledTimes(1);
    expect(
      f.mastery.recommendationEvidenceFromRows.mock.calls.every((call) =>
        Array.isArray(call[2]),
      ),
    ).toBe(true);
  });

  it.each(['STUDENT', 'INSTRUCTOR', 'ADMIN'] as const)(
    'preserves canLearn for an active %s',
    async (role) => {
      const f = fixture(1);
      expect(
        (
          await f.service.list({ ...student, role }, context, {
            page: 1,
            limit: 3,
          })
        ).total,
      ).toBe(1);
    },
  );

  it('rejects inactive accounts before asking providers for data', async () => {
    const f = fixture();
    await expect(
      f.service.list({ ...student, status: 'INACTIVE' }, context, {
        page: 1,
        limit: 3,
      }),
    ).rejects.toThrow();
    expect(f.course.enrollments).not.toHaveBeenCalled();
  });

  it('returns an empty page for no enrollments without database work', async () => {
    const f = fixture(0);
    expect(
      await f.service.list(student, context, { page: 1, limit: 3 }),
    ).toEqual({ page: 1, limit: 3, total: 0, items: [] });
    expect(f.database.readSnapshot).not.toHaveBeenCalled();
  });

  it('does not recommend skills with insufficient question evidence', async () => {
    const f = fixture();
    f.mastery.recommendationEvidenceFromRows.mockReturnValue({
      skills: [
        {
          skillId: 'skill',
          scorePercent: 20,
          evidenceCount: 2,
          questionCount: 4,
          level: 'BEGINNER',
        },
      ],
      activeSkills: new Map([['skill', 'Kỹ năng']]),
      history: [],
    });
    expect(
      (await f.service.list(student, context, { page: 1, limit: 3 })).items,
    ).toEqual([]);
    expect(f.progress.recommendableContentFromRows).not.toHaveBeenCalled();
  });

  it('propagates provider failures instead of returning misleading partial rankings', async () => {
    const f = fixture();
    f.course.structures.mockRejectedValueOnce(new Error('Course unavailable'));
    await expect(
      f.service.list(student, context, { page: 1, limit: 3 }),
    ).rejects.toThrow('Course unavailable');
  });

  it('shares versioned structures but reads learner evidence again for 11 courses', async () => {
    const f = fixture(11);
    const query = { page: 1, limit: 20 };
    const first = await f.service.list(student, context, query);
    expect(first.total).toBe(11);
    expect(await f.service.list(student, context, query)).toEqual(first);
    expect(f.course.structures).toHaveBeenCalledTimes(1);
    expect(f.database.readSnapshot).toHaveBeenCalledTimes(2);
  });

  it('limits concurrent Course batches to four', async () => {
    const f = fixture(100);
    await f.service.list(student, context, { page: 1, limit: 20 });
    expect(f.course.structures).toHaveBeenCalledTimes(5);
    expect(f.maximum()).toBe(4);
  });

  it('keeps pagination totals for a page beyond the ranked candidates', async () => {
    const f = fixture();
    expect(
      await f.service.list(student, context, { page: 5, limit: 3 }),
    ).toEqual({ page: 5, limit: 3, total: 9, items: [] });
  });
});
