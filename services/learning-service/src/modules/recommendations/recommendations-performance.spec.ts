import type {
  AuthUser,
  EnrollmentSnapshotData,
  SkillMasteryData,
} from '@lms/contracts';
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
    structure: jest.fn(async (enrollment: EnrollmentSnapshotData) => {
      active++;
      maximum = Math.max(maximum, active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return { courseId: enrollment.courseId };
    }),
  };
  const mastery = {
    recommendationEvidence: jest.fn(
      async (
        enrollment: EnrollmentSnapshotData,
        _structure: unknown,
        _asOf: number,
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
  const progress = {
    recommendableContent: jest.fn(
      async (enrollment: EnrollmentSnapshotData) => ({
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
  const prerequisites = { get: jest.fn(async () => ({ edges: [] })) };
  const database = { readTime: jest.fn(async () => asOf) };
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
    expect(f.course.structure).toHaveBeenCalledTimes(9);
    expect(f.maximum()).toBe(4);
    expect(f.database.readTime).toHaveBeenCalledTimes(1);
    expect(
      f.mastery.recommendationEvidence.mock.calls.every(
        (call) => call[2] === asOf,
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
    expect(f.database.readTime).not.toHaveBeenCalled();
  });

  it('does not recommend skills with insufficient question evidence', async () => {
    const f = fixture();
    f.mastery.recommendationEvidence.mockResolvedValue({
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
    expect(f.progress.recommendableContent).not.toHaveBeenCalled();
  });

  it('propagates provider failures instead of returning misleading partial rankings', async () => {
    const f = fixture();
    f.course.structure.mockRejectedValueOnce(new Error('Course unavailable'));
    await expect(
      f.service.list(student, context, { page: 1, limit: 3 }),
    ).rejects.toThrow('Course unavailable');
  });

  it('keeps pagination totals for a page beyond the ranked candidates', async () => {
    const f = fixture();
    expect(
      await f.service.list(student, context, { page: 5, limit: 3 }),
    ).toEqual({ page: 5, limit: 3, total: 9, items: [] });
  });
});
