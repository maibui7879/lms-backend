import type { AuthUser } from '@lms/contracts';
import { QuizAttempt } from './entities/quiz-attempt.entity';
import { QuizAttemptService } from './quiz-attempt.service';

const owner: AuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'student@example.com',
  role: 'STUDENT',
  status: 'ACTIVE',
};

function fixture() {
  const row = {
    id: '22222222-2222-4222-8222-222222222222',
    quizId: '33333333-3333-4333-8333-333333333333',
    courseId: '44444444-4444-4444-8444-444444444444',
    userId: owner.id,
    assessmentVersion: 3,
    attemptStatus: 'IN_PROGRESS',
    gradingStatus: 'NOT_GRADED',
    score: null,
    maxScore: null,
    passed: null,
    gradedAt: null,
  } as QuizAttempt;
  const findOneBy = jest.fn(async () => row);
  const manager = {
    getRepository: (entity: unknown) =>
      entity === QuizAttempt ? { findOneBy } : undefined,
  };
  const service = new QuizAttemptService(
    { manager } as never,
    {} as never,
    {} as never,
  );
  return { row, service, findOneBy };
}

describe('get quiz result', () => {
  it('returns null scores while the attempt is waiting for grading', async () => {
    const f = fixture();
    expect(await f.service.getResult(f.row.id, owner)).toEqual({
      attemptId: f.row.id,
      quizId: f.row.quizId,
      courseId: f.row.courseId,
      userId: owner.id,
      assessmentVersion: 3,
      attemptStatus: 'IN_PROGRESS',
      gradingStatus: 'NOT_GRADED',
      score: null,
      maxScore: null,
      passed: null,
      gradedAt: null,
    });
  });

  it('returns stored scores for a submitted or expired graded attempt', async () => {
    const f = fixture();
    f.row.attemptStatus = 'EXPIRED';
    f.row.gradingStatus = 'GRADED';
    f.row.score = '3';
    f.row.maxScore = '5';
    f.row.passed = false;
    f.row.gradedAt = new Date('2026-01-01T00:01:00.000Z');
    expect(await f.service.getResult(f.row.id, owner)).toMatchObject({
      attemptStatus: 'EXPIRED',
      gradingStatus: 'GRADED',
      score: 3,
      maxScore: 5,
      passed: false,
      gradedAt: '2026-01-01T00:01:00.000Z',
    });
    expect(f.findOneBy).toHaveBeenCalledWith({ id: f.row.id });
  });

  it('rejects another learner and does not invent a zero score for incomplete graded data', async () => {
    const f = fixture();
    await expect(
      f.service.getResult(f.row.id, {
        ...owner,
        id: '55555555-5555-4555-8555-555555555555',
      }),
    ).rejects.toMatchObject({ response: { code: 'NOT_ATTEMPT_OWNER' } });
    f.row.gradingStatus = 'GRADED';
    await expect(f.service.getResult(f.row.id, owner)).rejects.toMatchObject({
      response: { code: 'INTERNAL_ERROR' },
    });
  });
});
