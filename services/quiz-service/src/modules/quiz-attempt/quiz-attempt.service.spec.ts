import type { AuthUser } from '@lms/contracts';
import { IdempotencyKey } from '../../infrastructure/idempotency/idempotency-key.entity';
import { QuizQuestion } from '../quiz-question/entities/quiz-question.entity';
import { Quiz } from '../quiz/entities/quiz.entity';
import { QuizAttempt } from './entities/quiz-attempt.entity';
import { AttemptAnswer } from './entities/attempt-answer.entity';
import { QuizAttemptService } from './quiz-attempt.service';

const id = '55555555-5555-4555-8555-555555555555';
const user: AuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'student@example.com',
  role: 'STUDENT',
  status: 'ACTIVE',
};
const context = { requestId: 'request-1', authorization: 'Bearer test' };
const quiz = {
  id,
  courseId: '33333333-3333-4333-8333-333333333333',
  chapterId: '00000000-0000-4000-8000-000000000201',
  lessonId: '00000000-0000-4000-8000-000000000211',
  instructorId: '22222222-2222-4222-8222-222222222222',
  title: 'Quiz',
  placement: 'LESSON',
  status: 'PUBLISHED',
  assessmentVersion: 1,
  version: 2,
  policy: {
    quizType: 'GRADED',
    durationSeconds: 600,
    passingScorePercent: 70,
    maxAttempts: 2,
    requiredForCompletion: true,
    shuffleQuestions: false,
    shuffleChoices: false,
    reviewPolicy: 'AFTER_SUBMISSION',
  },
};
const question = {
  id: '66666666-6666-4666-8666-666666666666',
  type: 'SINGLE_CHOICE',
  prompt: 'One plus one?',
  points: '2',
  sortOrder: 0,
  choices: [
    { id: '77777777-7777-4777-8777-777777777777', text: '2' },
    { id: '88888888-8888-4888-8888-888888888888', text: '3' },
  ],
  correctChoiceIds: ['77777777-7777-4777-8777-777777777777'],
  skillIds: [],
  explanation: 'One plus one is two',
};

function fixture() {
  const findQuiz = jest.fn().mockResolvedValue(quiz);
  const findKey = jest.fn().mockResolvedValue(null);
  const saveKey = jest.fn().mockImplementation(async (row) => row);
  const findActive = jest.fn().mockResolvedValue(null);
  const count = jest.fn().mockResolvedValue(0);
  const saveAttempt = jest.fn().mockImplementation(async (row) => ({
    ...row,
    id: '99999999-9999-4999-8999-999999999999',
  }));
  const keys = {
    findOneBy: findKey,
    create: (row: unknown) => row,
    save: saveKey,
  };
  const attempts = {
    findOneBy: findActive,
    countBy: count,
    create: (row: unknown) => row,
    save: saveAttempt,
  };
  const questions = { find: jest.fn().mockResolvedValue([question]) };
  const findAnswers = jest.fn().mockResolvedValue([]);
  const manager = {
    getRepository: (entity: unknown) =>
      entity === Quiz
        ? { findOne: jest.fn().mockResolvedValue(quiz) }
        : entity === IdempotencyKey
          ? keys
          : entity === QuizAttempt
            ? attempts
            : entity === QuizQuestion
              ? questions
              : entity === AttemptAnswer
                ? { findBy: findAnswers }
                : undefined,
    transaction: async (run: (manager: unknown) => Promise<unknown>) =>
      run(manager),
  };
  const course = {
    requireLearnerCourseAccess: jest
      .fn()
      .mockResolvedValue({ allowed: true, contentVersion: 1 }),
    requireLearnerQuizAccess: jest
      .fn()
      .mockResolvedValue({ allowed: true, contentVersion: 1 }),
    learningStructure: jest.fn().mockResolvedValue({}),
  };
  const learning = {
    requirePrerequisites: jest.fn().mockResolvedValue(undefined),
  };
  const service = new QuizAttemptService(
    { findOneBy: findQuiz, manager } as never,
    course as never,
    learning as never,
  );
  return {
    service,
    findKey,
    findActive,
    count,
    saveAttempt,
    saveKey,
    course,
    learning,
    findAnswers,
  };
}

describe('learner catalog', () => {
  it('reads once and only returns published, matching quiz references', async () => {
    const rows = [
      quiz,
      { ...quiz, id: 'draft', status: 'DRAFT' },
      { ...quiz, id: 'old', assessmentVersion: 2 },
      { ...quiz, id: 'foreign', courseId: 'other' },
      { ...quiz, id: 'wrong', placement: 'SECTION_END' },
    ];
    const find = jest.fn().mockResolvedValue(rows);
    const quizCourses = jest.fn().mockResolvedValue([
      {
        courseId: quiz.courseId,
        quizReferences: [
          id,
          id,
          'missing',
          'draft',
          'old',
          'foreign',
          'wrong',
        ].map((quizId) => ({
          quizId,
          assessmentVersion: 1,
          lessonTitle: 'Lesson',
          locked: true,
        })),
      },
    ]);
    const service = new QuizAttemptService(
      { find } as never,
      {} as never,
      { quizCourses } as never,
    );
    const [course] = await service.catalog(user, context);
    expect(quizCourses).toHaveBeenCalledWith(user.id, context);
    expect(find).toHaveBeenCalledTimes(1);
    expect(course).toMatchObject({
      missing: 2,
      unavailable: 3,
      items: [{ quizId: id, title: quiz.title, locked: true }],
    });
  });
});

describe('startAttempt', () => {
  it('restores persisted selections when a new key resumes an active attempt', async () => {
    const f = fixture();
    const first = await f.service.start(
      id,
      {},
      'original-start',
      user,
      context,
    );
    const attempt = f.saveAttempt.mock.calls[0][0];
    f.findActive.mockResolvedValue({
      ...attempt,
      id: first.data.attemptId,
      revision: 1,
    });
    f.findAnswers.mockResolvedValue([
      { questionId: question.id, selectedChoiceIds: [question.choices[0].id] },
    ]);
    const resumed = await f.service.start(
      id,
      {},
      'new-start-key',
      user,
      context,
    );
    expect(resumed.data.attemptId).toBe(first.data.attemptId);
    expect(resumed.data.answers).toEqual([
      { questionId: question.id, selectedChoiceIds: [question.choices[0].id] },
    ]);
    expect(resumed.data.revision).toBe(1);
    expect(f.saveAttempt).toHaveBeenCalledTimes(1);
    expect(resumed.data.questions[0]).not.toHaveProperty('correctChoiceIds');
  });
  it('saves a fixed question/policy copy and returns no answer key', async () => {
    const f = fixture();
    const response = await f.service.start(id, {}, 'start-1', user, context);
    expect(response.data.attemptStatus).toBe('IN_PROGRESS');
    expect(response.data.gradingStatus).toBe('NOT_GRADED');
    expect(response.data.revision).toBe(0);
    expect(
      Date.parse(response.data.expiresAt) - Date.parse(response.data.startedAt),
    ).toBe(600_000);
    expect(response.data.questions[0]).not.toHaveProperty('correctChoiceIds');
    expect(response.data.questions[0]).not.toHaveProperty('explanation');
    expect(
      f.saveAttempt.mock.calls[0][0].questionsSnapshot[0].correctChoiceIds,
    ).toEqual(question.correctChoiceIds);
    expect(f.saveKey).toHaveBeenCalledTimes(1);
  });

  it('rejects a new attempt when the limit is reached', async () => {
    const f = fixture();
    f.count.mockResolvedValue(2);
    await expect(
      f.service.start(id, {}, 'start-2', user, context),
    ).rejects.toMatchObject({
      response: { code: 'ATTEMPT_LIMIT_REACHED' },
    });
    expect(f.saveAttempt).not.toHaveBeenCalled();
  });

  it('replays a saved request without asking external services again', async () => {
    const f = fixture();
    const first = await f.service.start(id, {}, 'start-3', user, context);
    const key = f.saveKey.mock.calls[0][0];
    f.findKey.mockResolvedValue(key);
    f.course.requireLearnerQuizAccess.mockClear();
    expect(await f.service.start(id, {}, 'start-3', user, context)).toEqual(
      first,
    );
    expect(f.course.requireLearnerQuizAccess).not.toHaveBeenCalled();
    expect(f.saveAttempt).toHaveBeenCalledTimes(1);
  });

  it('does not write when Learning rejects the prerequisites', async () => {
    const f = fixture();
    f.learning.requirePrerequisites.mockRejectedValue(new Error('locked'));
    await expect(
      f.service.start(id, {}, 'start-4', user, context),
    ).rejects.toThrow('locked');
    expect(f.saveAttempt).not.toHaveBeenCalled();
  });
});
