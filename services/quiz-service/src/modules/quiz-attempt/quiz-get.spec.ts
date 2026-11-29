import type { AuthUser } from '@lms/contracts';
import { AttemptAnswer } from './entities/attempt-answer.entity';
import { QuizAttempt } from './entities/quiz-attempt.entity';
import { QuizAttemptService } from './quiz-attempt.service';

const owner: AuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'student@example.com',
  role: 'STUDENT',
  status: 'ACTIVE',
};
const firstId = '22222222-2222-4222-8222-222222222222';
const secondId = '33333333-3333-4333-8333-333333333333';
const choiceId = '44444444-4444-4444-8444-444444444444';
const otherChoiceId = '99999999-9999-4999-8999-999999999999';

describe('get attempt', () => {
  it('returns the original question order and saved choices without answer keys or points awarded', async () => {
    const row = {
      id: '55555555-5555-4555-8555-555555555555',
      quizId: '66666666-6666-4666-8666-666666666666',
      courseId: '77777777-7777-4777-8777-777777777777',
      userId: owner.id,
      assessmentVersion: 1,
      policySnapshot: {
        quizType: 'GRADED',
        durationSeconds: 60,
        passingScorePercent: 70,
        maxAttempts: 2,
        requiredForCompletion: true,
        shuffleQuestions: true,
        shuffleChoices: true,
        reviewPolicy: 'AFTER_SUBMISSION',
      },
      questionsSnapshot: [
        {
          id: secondId,
          type: 'SINGLE_CHOICE',
          prompt: 'Second',
          choices: [
            { id: choiceId, text: 'A' },
            { id: otherChoiceId, text: 'B' },
          ],
          points: 2,
          correctChoiceIds: [choiceId],
          skillIds: [],
          explanation: 'Secret',
        },
        {
          id: firstId,
          type: 'SINGLE_CHOICE',
          prompt: 'First',
          choices: [
            { id: choiceId, text: 'A' },
            { id: otherChoiceId, text: 'B' },
          ],
          points: 1,
          correctChoiceIds: [choiceId],
          skillIds: [],
          explanation: 'Secret',
        },
      ],
      attemptStatus: 'SUBMITTED',
      gradingStatus: 'GRADED',
      startedAt: new Date('2026-01-01T00:00:00.000Z'),
      expiresAt: new Date('2026-01-01T00:01:00.000Z'),
      submittedAt: new Date('2026-01-01T00:00:30.000Z'),
      revision: 2,
    } as unknown as QuizAttempt;
    const findAttempt = jest.fn(async () => row);
    const findAnswers = jest.fn(async () => [
      {
        questionId: firstId,
        selectedChoiceIds: [choiceId],
        pointsAwarded: '1',
        isCorrect: true,
      },
      {
        questionId: secondId,
        selectedChoiceIds: [choiceId],
        pointsAwarded: '2',
        isCorrect: true,
      },
    ]);
    const manager = {
      getRepository: (entity: unknown) =>
        entity === QuizAttempt
          ? { findOneBy: findAttempt }
          : entity === AttemptAnswer
            ? { findBy: findAnswers }
            : undefined,
    };
    const service = new QuizAttemptService(
      { manager } as never,
      {} as never,
      {} as never,
    );
    const data = await service.get(row.id, owner);
    expect(data.questions.map((question) => question.id)).toEqual([
      secondId,
      firstId,
    ]);
    expect(data.answers.map((answer) => answer.questionId)).toEqual([
      secondId,
      firstId,
    ]);
    expect(data.answers[0]).toEqual({
      questionId: secondId,
      selectedChoiceIds: [choiceId],
    });
    expect(data.attemptStatus).toBe('SUBMITTED');
    expect(data.revision).toBe(2);
    expect(Number.isFinite(Date.parse(data.serverTime))).toBe(true);
    expect(JSON.stringify(data)).not.toContain('correctChoiceIds');
    expect(JSON.stringify(data)).not.toContain('explanation');
    expect(JSON.stringify(data)).not.toContain('pointsAwarded');
    expect(findAnswers).toHaveBeenCalledWith({ attemptId: row.id });
  });

  it('does not load answers for another student', async () => {
    const row = {
      id: '55555555-5555-4555-8555-555555555555',
      userId: owner.id,
    } as QuizAttempt;
    const findAnswers = jest.fn();
    const manager = {
      getRepository: (entity: unknown) =>
        entity === QuizAttempt
          ? { findOneBy: async () => row }
          : { findBy: findAnswers },
    };
    const service = new QuizAttemptService(
      { manager } as never,
      {} as never,
      {} as never,
    );
    await expect(
      service.get(row.id, {
        ...owner,
        id: '88888888-8888-4888-8888-888888888888',
      }),
    ).rejects.toMatchObject({ response: { code: 'NOT_ATTEMPT_OWNER' } });
    expect(findAnswers).not.toHaveBeenCalled();
  });
});
