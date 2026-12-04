import type { AuthUser } from '@lms/contracts';
import { AttemptAnswer } from './entities/attempt-answer.entity';
import { QuizAttempt } from './entities/quiz-attempt.entity';
import { QuizAttemptService } from './quiz-attempt.service';
import { QuizExpiryWorker } from './quiz-expiry.worker';
import { OutboxEvent } from '../../infrastructure/outbox/outbox-event.entity';

const questionId = '11111111-1111-4111-8111-111111111111';
const right = '22222222-2222-4222-8222-222222222222';
const wrong = '33333333-3333-4333-8333-333333333333';
const owner: AuthUser = {
  id: '44444444-4444-4444-8444-444444444444',
  email: 'a@b.com',
  role: 'STUDENT',
  status: 'ACTIVE',
};

function attempt() {
  return {
    id: '55555555-5555-4555-8555-555555555555',
    quizId: '66666666-6666-4666-8666-666666666666',
    courseId: '77777777-7777-4777-8777-777777777777',
    userId: owner.id,
    assessmentVersion: 1,
    policySnapshot: {
      quizType: 'GRADED',
      durationSeconds: 30,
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
        choices: [
          { id: right, text: 'Yes' },
          { id: wrong, text: 'No' },
        ],
        points: 2,
        correctChoiceIds: [right],
        skillIds: [],
      },
    ],
    attemptStatus: 'IN_PROGRESS',
    gradingStatus: 'NOT_GRADED',
    startedAt: new Date(Date.now() - 1000),
    expiresAt: new Date(Date.now() + 30000),
    submittedAt: null,
    revision: 0,
    score: null,
    maxScore: null,
    passed: null,
    gradedAt: null,
    skillScores: null,
    progressSyncStatus: null,
    eventId: null,
  } as unknown as QuizAttempt;
}

describe('save answers', () => {
  function fixture(row = attempt()) {
    const stored: AttemptAnswer[] = [];
    const answers = {
      delete: jest.fn(async () => {
        stored.length = 0;
      }),
      create: (value: AttemptAnswer) => value,
      save: jest.fn(async (rows: AttemptAnswer[]) => {
        stored.push(...rows);
      }),
    };
    const attempts = {
      findOne: jest.fn(async () => row),
      save: jest.fn(async () => row),
    };
    const manager = {
      getRepository: (entity: unknown) =>
        entity === QuizAttempt
          ? attempts
          : entity === AttemptAnswer
            ? answers
            : undefined,
      transaction: (fn: (manager: unknown) => Promise<unknown>) => fn(manager),
    };
    const course = {
      requireLearnerCourseAccess: jest
        .fn()
        .mockResolvedValue({ allowed: true }),
    };
    const service = new QuizAttemptService(
      { manager } as never,
      course as never,
      {} as never,
    );
    return { service, row, stored, attempts, answers, course };
  }

  it('replaces all saved choices and increases revision', async () => {
    const f = fixture();
    const saved = await f.service.saveAnswers(
      f.row.id,
      {
        expectedRevision: 0,
        answers: [{ questionId, selectedChoiceIds: [right] }],
      },
      owner,
    );
    expect(saved.revision).toBe(1);
    expect(saved.answers).toEqual([{ questionId, selectedChoiceIds: [right] }]);
    expect(f.stored).toHaveLength(1);
    const cleared = await f.service.saveAnswers(
      f.row.id,
      { expectedRevision: 1, answers: [] },
      owner,
    );
    expect(cleared.answers).toEqual([]);
    expect(f.stored).toHaveLength(0);
    expect(f.row.revision).toBe(2);
  });
  it('does not persist a new revision when enrollment was cancelled', async () => {
    const f = fixture();
    f.course.requireLearnerCourseAccess.mockRejectedValueOnce(
      new Error('Enrollment required'),
    );
    await expect(
      f.service.saveAnswers(
        f.row.id,
        { expectedRevision: 0, answers: [] },
        { ...owner, role: 'INSTRUCTOR' },
      ),
    ).rejects.toThrow('Enrollment required');
    expect(f.attempts.save).not.toHaveBeenCalled();
    expect(f.row.revision).toBe(0);
  });

  it('rejects stale, foreign, invalid and expired saves before changing data', async () => {
    const f = fixture();
    const save = (
      revision: number,
      answers: { questionId: string; selectedChoiceIds: string[] }[],
      user = owner,
    ) =>
      f.service.saveAnswers(
        f.row.id,
        { expectedRevision: revision, answers },
        user,
      );
    await expect(save(1, [])).rejects.toMatchObject({
      response: { code: 'REVISION_CONFLICT' },
    });
    await expect(
      save(0, [
        {
          questionId,
          selectedChoiceIds: ['88888888-8888-4888-8888-888888888888'],
        },
      ]),
    ).rejects.toMatchObject({ response: { code: 'INVALID_ANSWER' } });
    await expect(
      save(0, [], { ...owner, id: '99999999-9999-4999-8999-999999999999' }),
    ).rejects.toMatchObject({ response: { code: 'NOT_ATTEMPT_OWNER' } });
    f.row.expiresAt = new Date(Date.now() - 1);
    await expect(save(0, [])).rejects.toMatchObject({
      response: { code: 'ATTEMPT_EXPIRED' },
    });
    expect(f.answers.delete).not.toHaveBeenCalled();
  });
});

describe('expired attempt worker', () => {
  it('grades the saved snapshot once and writes a matching outbox event', async () => {
    const row = attempt();
    row.expiresAt = new Date(Date.now() - 1);
    const savedAnswer = {
      questionId,
      selectedChoiceIds: [right],
      isCorrect: null,
      pointsAwarded: null,
    } as unknown as AttemptAnswer;
    const events: OutboxEvent[] = [];
    const query = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      setLock: jest.fn().mockReturnThis(),
      setOnLocked: jest.fn().mockReturnThis(),
      getMany: jest.fn(async () =>
        row.attemptStatus === 'IN_PROGRESS' ? [row] : [],
      ),
    };
    const attempts = {
      createQueryBuilder: () => query,
      save: jest.fn(async () => row),
    };
    const answers = {
      findBy: jest.fn(async () => [savedAnswer]),
      save: jest.fn(async () => undefined),
    };
    const outbox = {
      create: (event: OutboxEvent) => event,
      save: jest.fn(async (event: OutboxEvent) => {
        events.push(event);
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
              : undefined,
    };
    const worker = new QuizExpiryWorker({
      transaction: (fn: (manager: unknown) => Promise<number>) => fn(manager),
    } as never);
    expect(await worker.runOnce()).toBe(1);
    expect(row.attemptStatus).toBe('EXPIRED');
    expect(row.gradingStatus).toBe('GRADED');
    expect(row.score).toBe('2');
    expect(row.passed).toBe(true);
    expect(savedAnswer.pointsAwarded).toBe('2');
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({
      eventId: row.eventId,
      version: 2,
      payload: { attemptId: row.id, score: 2, maxScore: 2, passed: true },
    });
    expect(await worker.runOnce()).toBe(0);
    expect(events).toHaveLength(1);
  });
});
