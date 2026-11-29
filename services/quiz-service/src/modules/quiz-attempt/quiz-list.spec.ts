import type { AuthUser } from '@lms/contracts';
import { QuizAttempt } from './entities/quiz-attempt.entity';
import { QuizAttemptService } from './quiz-attempt.service';
import { AttemptQueryPipe } from './attempt-query.pipe';

const student: AuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'student@example.com',
  role: 'STUDENT',
  status: 'ACTIVE',
};
const quizId = '22222222-2222-4222-8222-222222222222';
const courseId = '33333333-3333-4333-8333-333333333333';

function row(status: 'IN_PROGRESS' | 'SUBMITTED' | 'EXPIRED'): QuizAttempt {
  return {
    id:
      status === 'IN_PROGRESS'
        ? '44444444-4444-4444-8444-444444444444'
        : status === 'SUBMITTED'
          ? '55555555-5555-4555-8555-555555555555'
          : '66666666-6666-4666-8666-666666666666',
    quizId,
    quiz: { title: 'Algebra quiz' },
    courseId,
    userId: student.id,
    assessmentVersion: 1,
    attemptStatus: status,
    gradingStatus: status === 'IN_PROGRESS' ? 'NOT_GRADED' : 'GRADED',
    startedAt: new Date('2026-01-01T00:00:00.000Z'),
    expiresAt: new Date('2026-01-01T00:10:00.000Z'),
    submittedAt:
      status === 'SUBMITTED' ? new Date('2026-01-01T00:04:00.000Z') : null,
    revision: 2,
    score: status === 'IN_PROGRESS' ? null : '3',
    maxScore: status === 'IN_PROGRESS' ? null : '5',
    passed: status === 'IN_PROGRESS' ? null : false,
    gradedAt:
      status === 'IN_PROGRESS' ? null : new Date('2026-01-01T00:11:00.000Z'),
  } as QuizAttempt;
}

describe('list my attempts', () => {
  it('filters by the signed-in user and quiz, pages newest first, and returns no answers', async () => {
    const findAndCount = jest.fn(
      async () =>
        [[row('SUBMITTED'), row('EXPIRED')], 7] as [QuizAttempt[], number],
    );
    const manager = {
      getRepository: (entity: unknown) =>
        entity === QuizAttempt ? { findAndCount } : undefined,
    };
    const service = new QuizAttemptService(
      { manager } as never,
      {} as never,
      {} as never,
    );
    const page = await service.listMine({ quizId, page: 2, limit: 2 }, student);
    expect(findAndCount).toHaveBeenCalledWith({
      where: { userId: student.id, quizId },
      relations: { quiz: true },
      order: { startedAt: 'DESC', id: 'DESC' },
      skip: 2,
      take: 2,
    });
    expect(page).toMatchObject({ page: 2, limit: 2, total: 7 });
    expect(page.items[0]).toMatchObject({
      quizTitle: 'Algebra quiz',
      attemptStatus: 'SUBMITTED',
      finishedAt: '2026-01-01T00:04:00.000Z',
      score: 3,
      maxScore: 5,
      passed: false,
    });
    expect(page.items[1]).toMatchObject({
      attemptStatus: 'EXPIRED',
      submittedAt: null,
      finishedAt: '2026-01-01T00:10:00.000Z',
    });
    expect(JSON.stringify(page)).not.toContain('answers');
    expect(JSON.stringify(page)).not.toContain('correctChoiceIds');
  });

  it('uses default pagination and keeps pending scores null', async () => {
    const findAndCount = jest.fn(
      async () => [[row('IN_PROGRESS')], 1] as [QuizAttempt[], number],
    );
    const manager = { getRepository: () => ({ findAndCount }) };
    const service = new QuizAttemptService(
      { manager } as never,
      {} as never,
      {} as never,
    );
    const page = await service.listMine({}, student);
    expect(findAndCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: student.id },
        skip: 0,
        take: 20,
      }),
    );
    expect(page.items[0]).toMatchObject({
      attemptStatus: 'IN_PROGRESS',
      finishedAt: null,
      score: null,
      maxScore: null,
      passed: null,
      gradedAt: null,
    });
  });
});

describe('AttemptQueryPipe', () => {
  const pipe = new AttemptQueryPipe();
  it('accepts page, limit and quizId from the URL', () => {
    expect(pipe.transform({ page: '2', limit: '10', quizId })).toEqual({
      page: 2,
      limit: 10,
      quizId,
    });
  });
  it.each([
    { page: '0' },
    { page: '1.5' },
    { limit: '101' },
    { quizId: 'invalid' },
    { userId: student.id },
  ])('rejects an invalid query %j', (query) => {
    expect(() => pipe.transform(query)).toThrow();
  });
});
