import type { AuthUser } from '@lms/contracts';
import { IdempotencyKey } from '../../infrastructure/idempotency/idempotency-key.entity';
import { OutboxEvent } from '../../infrastructure/outbox/outbox-event.entity';
import { AttemptAnswer } from './entities/attempt-answer.entity';
import { QuizAttempt } from './entities/quiz-attempt.entity';
import { QuizAttemptService } from './quiz-attempt.service';

const owner: AuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'student@example.com',
  role: 'STUDENT',
  status: 'ACTIVE',
};
const questionId = '22222222-2222-4222-8222-222222222222';
const right = '33333333-3333-4333-8333-333333333333';

function fixture() {
  const attempt = {
    id: '44444444-4444-4444-8444-444444444444',
    quizId: '55555555-5555-4555-8555-555555555555',
    courseId: '66666666-6666-4666-8666-666666666666',
    userId: owner.id,
    assessmentVersion: 1,
    policySnapshot: {
      quizType: 'GRADED',
      durationSeconds: 60,
      passingScorePercent: 70,
      maxAttempts: 2,
      requiredForCompletion: true,
      shuffleQuestions: false,
      shuffleChoices: false,
      reviewPolicy: 'AFTER_SUBMISSION',
    },
    questionsSnapshot: [
      {
        id: questionId,
        type: 'SINGLE_CHOICE',
        prompt: 'Q',
        choices: [{ id: right, text: 'Right' }],
        points: 2,
        correctChoiceIds: [right],
        skillIds: [],
      },
    ],
    attemptStatus: 'IN_PROGRESS',
    gradingStatus: 'NOT_GRADED',
    revision: 1,
    expiresAt: new Date(Date.now() + 60000),
    startedAt: new Date(),
    submittedAt: null,
    score: null,
    maxScore: null,
    passed: null,
    gradedAt: null,
    eventId: null,
  } as unknown as QuizAttempt;
  const answer = {
    questionId,
    selectedChoiceIds: [right],
    isCorrect: null,
    pointsAwarded: null,
  } as unknown as AttemptAnswer;
  const savedEvents: OutboxEvent[] = [];
  const storedKeys: IdempotencyKey[] = [];
  const attempts = {
    findOne: jest.fn(async () => attempt),
    save: jest.fn(async () => attempt),
  };
  const answers = {
    findBy: jest.fn(async () => [answer]),
    save: jest.fn(async () => undefined),
  };
  const outbox = {
    create: (row: OutboxEvent) => row,
    save: jest.fn(async (row: OutboxEvent) => {
      savedEvents.push(row);
    }),
  };
  const keys = {
    findOneBy: jest.fn(
      async (where: { idempotencyKey: string }) =>
        storedKeys.find((row) => row.idempotencyKey === where.idempotencyKey) ??
        null,
    ),
    create: (row: IdempotencyKey) => row,
    save: jest.fn(async (row: IdempotencyKey) => {
      storedKeys.push(row);
    }),
  };
  const manager = {
    getRepository: (entity: unknown) =>
      entity === QuizAttempt
        ? attempts
        : entity === AttemptAnswer
          ? answers
          : entity === OutboxEvent
            ? outbox
            : entity === IdempotencyKey
              ? keys
              : undefined,
    transaction: (fn: (manager: unknown) => Promise<unknown>) => fn(manager),
  };
  const course = {
    requireLearnerCourseAccess: jest.fn().mockResolvedValue({ allowed: true }),
  };
  const service = new QuizAttemptService(
    { manager } as never,
    course as never,
    {} as never,
  );
  return {
    service,
    attempt,
    answer,
    attempts,
    savedEvents,
    storedKeys,
    course,
  };
}

describe('submit attempt', () => {
  it.each(['INSTRUCTOR', 'ADMIN'] as const)(
    'allows the same attempt owner to submit after role becomes %s',
    async (role) => {
      const f = fixture();
      const result = await f.service.submit(
        f.attempt.id,
        { expectedRevision: 1 },
        'promoted',
        { ...owner, role },
        'request',
      );
      expect(result.data.attemptId).toBe(f.attempt.id);
      expect(f.savedEvents).toHaveLength(1);
      expect(f.course.requireLearnerCourseAccess).toHaveBeenCalledWith(
        f.attempt.courseId,
        owner.id,
        { requestId: 'request' },
        f.attempt.startedAt,
      );
    },
  );
  it.each(['cancelled', 'suspended', 'legacy self-enrollment'])(
    'does not grade when the access gate rejects %s',
    async () => {
      const f = fixture();
      f.course.requireLearnerCourseAccess.mockRejectedValueOnce(
        new Error('Course access revoked'),
      );
      await expect(
        f.service.submit(
          f.attempt.id,
          { expectedRevision: 1 },
          'revoked',
          owner,
          'request',
        ),
      ).rejects.toThrow('Course access revoked');
      expect(f.savedEvents).toHaveLength(0);
      expect(f.attempts.save).not.toHaveBeenCalled();
      expect(f.storedKeys).toHaveLength(0);
    },
  );
  it('grades saved answers once and replays the same response for the same key', async () => {
    const f = fixture();
    const first = await f.service.submit(
      f.attempt.id,
      { expectedRevision: 1 },
      'submit-1',
      owner,
      'request-1',
    );
    expect(first.data).toMatchObject({
      attemptStatus: 'SUBMITTED',
      gradingStatus: 'GRADED',
      score: 2,
      maxScore: 2,
      passed: true,
    });
    expect(f.attempt.submittedAt).toBeInstanceOf(Date);
    expect(f.answer.pointsAwarded).toBe('2');
    expect(f.savedEvents).toHaveLength(1);
    expect(f.savedEvents[0].payload).toMatchObject({
      payload: { score: 2, passed: true },
    });
    expect(f.storedKeys).toHaveLength(1);
    const replay = await f.service.submit(
      f.attempt.id,
      { expectedRevision: 1 },
      'submit-1',
      owner,
      'request-2',
    );
    expect(replay).toEqual(first);
    expect(f.savedEvents).toHaveLength(1);
    await expect(
      f.service.submit(
        f.attempt.id,
        { expectedRevision: 1 },
        'submit-2',
        owner,
        'request-3',
      ),
    ).rejects.toMatchObject({
      response: { code: 'ATTEMPT_ALREADY_SUBMITTED' },
    });
    await expect(
      f.service.submit(
        f.attempt.id,
        { expectedRevision: 0 },
        'submit-1',
        owner,
        'request-4',
      ),
    ).rejects.toMatchObject({ response: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(f.attempts.findOne).toHaveBeenCalledWith({
      where: { id: f.attempt.id },
      lock: { mode: 'pessimistic_write' },
    });
  });

  it('rejects stale, expired and foreign submissions before grading', async () => {
    const f = fixture();
    await expect(
      f.service.submit(
        f.attempt.id,
        { expectedRevision: 0 },
        'stale',
        owner,
        'r',
      ),
    ).rejects.toMatchObject({ response: { code: 'REVISION_CONFLICT' } });
    await expect(
      f.service.submit(
        f.attempt.id,
        { expectedRevision: 1 },
        'foreign',
        { ...owner, id: '77777777-7777-4777-8777-777777777777' },
        'r',
      ),
    ).rejects.toMatchObject({ response: { code: 'NOT_ATTEMPT_OWNER' } });
    f.attempt.expiresAt = new Date(Date.now() - 1);
    await expect(
      f.service.submit(
        f.attempt.id,
        { expectedRevision: 1 },
        'late',
        owner,
        'r',
      ),
    ).rejects.toMatchObject({ response: { code: 'ATTEMPT_EXPIRED' } });
    expect(f.savedEvents).toHaveLength(0);
  });
});
