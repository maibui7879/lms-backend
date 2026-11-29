import type { QuizRecommendationContextQuery } from '@lms/contracts';
import { QuizInternalService } from './quiz-internal.service';

const quizId = '11111111-1111-4111-8111-111111111111';
const courseId = '22222222-2222-4222-8222-222222222222';
const userId = '33333333-3333-4333-8333-333333333333';
const attemptId = '44444444-4444-4444-8444-444444444444';
const skillId = '55555555-5555-4555-8555-555555555555';
const query: QuizRecommendationContextQuery = {
  courseId,
  userId,
  assessmentVersion: 2,
};

function fixture() {
  const attempts = {
    findOneBy: jest.fn(async () => ({
      id: attemptId,
      userId,
      courseId,
      eventId: null,
      attemptStatus: 'IN_PROGRESS',
      gradingStatus: 'NOT_GRADED',
      quizId,
      assessmentVersion: 2,
      policySnapshot: { quizType: 'GRADED', passingScorePercent: 60 },
      score: null as string | null,
      maxScore: null as string | null,
      passed: null as boolean | null,
      gradedAt: null as Date | null,
      skillScores: null as
        | {
            skillId: string;
            score: number;
            maxScore: number;
            questionCount: number;
          }[]
        | null,
    })),
    countBy: jest.fn(async () => 2),
    existsBy: jest.fn(async () => false),
  };
  const quizzes = {
    findOneBy: jest.fn(async () => ({
      id: quizId,
      courseId,
      assessmentVersion: 2,
      status: 'PUBLISHED',
      policy: { quizType: 'PRACTICE', maxAttempts: 3 },
    })),
  };
  const questions = {
    findBy: jest.fn(async () => [
      { skillIds: [skillId] },
      { skillIds: [skillId] },
    ]),
  };
  const service = new QuizInternalService(
    attempts as never,
    quizzes as never,
    questions as never,
  );
  return { service, attempts, quizzes, questions };
}

describe('Quiz internal reads for Learning', () => {
  it('returns ownership and sync identity without exposing answers', async () => {
    const f = fixture();
    expect(await f.service.attemptAccess(attemptId)).toEqual({
      attemptId,
      userId,
      courseId,
      eventId: null,
      attemptStatus: 'IN_PROGRESS',
      gradingStatus: 'NOT_GRADED',
    });
    expect(f.attempts.findOneBy).toHaveBeenCalledWith({ id: attemptId });
  });

  it('returns 404 for an unknown attempt', async () => {
    const f = fixture();
    f.attempts.findOneBy.mockResolvedValueOnce(null as never);
    await expect(f.service.attemptAccess(attemptId)).rejects.toMatchObject({
      response: { code: 'NOT_FOUND' },
    });
  });

  it('returns the graded snapshot with skill scores for Learning', async () => {
    const f = fixture();
    f.attempts.findOneBy.mockResolvedValueOnce({
      id: attemptId,
      quizId,
      userId,
      courseId,
      eventId: skillId,
      attemptStatus: 'SUBMITTED',
      gradingStatus: 'GRADED',
      assessmentVersion: 2,
      policySnapshot: { quizType: 'GRADED', passingScorePercent: 60 },
      score: '8',
      maxScore: '10',
      passed: true,
      gradedAt: new Date('2026-11-30T00:00:00.000Z'),
      skillScores: [{ skillId, score: 8, maxScore: 10, questionCount: 2 }],
    });
    expect(await f.service.gradedAssessment(attemptId)).toEqual({
      attemptId,
      quizId,
      courseId,
      userId,
      assessmentVersion: 2,
      quizType: 'GRADED',
      passingScorePercent: 60,
      score: 8,
      maxScore: 10,
      passed: true,
      gradedAt: '2026-11-30T00:00:00.000Z',
      skillScores: [{ skillId, score: 8, maxScore: 10, questionCount: 2 }],
    });
  });

  it('rejects an attempt that has not been graded', async () => {
    const f = fixture();
    await expect(f.service.gradedAssessment(attemptId)).rejects.toMatchObject({
      response: { code: 'COURSE_REQUIREMENTS_NOT_MET' },
    });
  });

  it('counts submitted and expired attempts and returns unique skills', async () => {
    const f = fixture();
    expect(await f.service.recommendationContext(quizId, query)).toEqual({
      quizId,
      courseId,
      userId,
      assessmentVersion: 2,
      quizType: 'PRACTICE',
      skillIds: [skillId],
      attemptsRemaining: 1,
      canStart: true,
    });
    expect(f.attempts.countBy).toHaveBeenCalledWith({
      quizId,
      userId,
      assessmentVersion: 2,
    });
    expect(f.attempts.existsBy).toHaveBeenCalledWith({
      quizId,
      userId,
      assessmentVersion: 2,
      attemptStatus: 'IN_PROGRESS',
    });
  });

  it('does not recommend a new attempt while one is in progress', async () => {
    const f = fixture();
    f.attempts.countBy.mockResolvedValueOnce(1);
    f.attempts.existsBy.mockResolvedValueOnce(true);
    await expect(
      f.service.recommendationContext(quizId, query),
    ).resolves.toMatchObject({ attemptsRemaining: 2, canStart: false });
  });

  it('clamps remaining attempts at zero and stops recommending archived quizzes', async () => {
    const f = fixture();
    f.attempts.countBy.mockResolvedValueOnce(4);
    f.quizzes.findOneBy.mockResolvedValueOnce({
      id: quizId,
      courseId,
      assessmentVersion: 2,
      status: 'ARCHIVED',
      policy: { quizType: 'PRACTICE', maxAttempts: 3 },
    });
    await expect(
      f.service.recommendationContext(quizId, query),
    ).resolves.toMatchObject({ attemptsRemaining: 0, canStart: false });
  });

  it('returns 404 on a different course or assessment version before reading learner attempts', async () => {
    const f = fixture();
    await expect(
      f.service.recommendationContext(quizId, {
        ...query,
        assessmentVersion: 1,
      }),
    ).rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
    expect(f.attempts.countBy).not.toHaveBeenCalled();
    expect(f.questions.findBy).not.toHaveBeenCalled();
  });
});
