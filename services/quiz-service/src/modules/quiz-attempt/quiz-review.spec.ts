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
const selectedId = '44444444-4444-4444-8444-444444444444';
const correctId = '55555555-5555-4555-8555-555555555555';

function fixture() {
  const attempt = {
    id: '66666666-6666-4666-8666-666666666666',
    userId: owner.id,
    assessmentVersion: 2,
    attemptStatus: 'SUBMITTED',
    gradingStatus: 'GRADED',
    policySnapshot: { reviewPolicy: 'AFTER_SUBMISSION' },
    questionsSnapshot: [
      {
        id: firstId,
        type: 'SINGLE_CHOICE',
        prompt: 'What is A?',
        choices: [
          { id: selectedId, text: 'B' },
          { id: correctId, text: 'A' },
        ],
        points: 2,
        correctChoiceIds: [correctId],
        explanation: 'Because A is right',
      },
      {
        id: secondId,
        type: 'SINGLE_CHOICE',
        prompt: 'Which answer is correct?',
        choices: [
          { id: correctId, text: 'A' },
          { id: selectedId, text: 'B' },
        ],
        points: 3,
        correctChoiceIds: [correctId],
        explanation: null,
      },
    ],
  } as QuizAttempt;
  const findOneBy = jest.fn(async () => attempt);
  const findBy = jest.fn(async () => [
    {
      questionId: firstId,
      selectedChoiceIds: [selectedId],
      pointsAwarded: '0',
    },
  ]);
  const manager = {
    getRepository: (entity: unknown) =>
      entity === QuizAttempt
        ? { findOneBy }
        : entity === AttemptAnswer
          ? { findBy }
          : undefined,
  };
  const service = new QuizAttemptService(
    { manager } as never,
    {} as never,
    {} as never,
  );
  return { attempt, service, findBy };
}

describe('get quiz review', () => {
  it('shows saved choices, correct choices, explanation and zero for unanswered questions', async () => {
    const f = fixture();
    expect(await f.service.getReview(f.attempt.id, owner)).toEqual({
      attemptId: f.attempt.id,
      assessmentVersion: 2,
      questions: [
        {
          questionId: firstId,
          type: 'SINGLE_CHOICE',
          prompt: 'What is A?',
          choices: [
            { id: selectedId, text: 'B' },
            { id: correctId, text: 'A' },
          ],
          selectedChoiceIds: [selectedId],
          correctChoiceIds: [correctId],
          pointsAwarded: 0,
          maxPoints: 2,
          explanation: 'Because A is right',
        },
        {
          questionId: secondId,
          type: 'SINGLE_CHOICE',
          prompt: 'Which answer is correct?',
          choices: [
            { id: correctId, text: 'A' },
            { id: selectedId, text: 'B' },
          ],
          selectedChoiceIds: [],
          correctChoiceIds: [correctId],
          pointsAwarded: 0,
          maxPoints: 3,
          explanation: null,
        },
      ],
    });
  });

  it('keeps answer keys hidden until grading and when review is disabled', async () => {
    const f = fixture();
    f.attempt.gradingStatus = 'NOT_GRADED';
    await expect(
      f.service.getReview(f.attempt.id, owner),
    ).rejects.toMatchObject({ response: { code: 'REVIEW_NOT_AVAILABLE' } });
    f.attempt.gradingStatus = 'GRADED';
    f.attempt.policySnapshot.reviewPolicy = 'NEVER';
    await expect(
      f.service.getReview(f.attempt.id, owner),
    ).rejects.toMatchObject({ response: { code: 'REVIEW_NOT_AVAILABLE' } });
    expect(f.findBy).not.toHaveBeenCalled();
  });

  it('rejects another student before loading saved answers', async () => {
    const f = fixture();
    await expect(
      f.service.getReview(f.attempt.id, {
        ...owner,
        id: '77777777-7777-4777-8777-777777777777',
      }),
    ).rejects.toMatchObject({ response: { code: 'NOT_ATTEMPT_OWNER' } });
    expect(f.findBy).not.toHaveBeenCalled();
  });
});
