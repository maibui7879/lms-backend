import type { AuthUser } from '@lms/contracts';
import { Quiz } from './entities/quiz.entity';
import { QuizService } from './quiz.service';

const owner: AuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'owner@example.com',
  role: 'INSTRUCTOR',
  status: 'ACTIVE',
};
const context = { authorization: 'Bearer token', requestId: 'request-1' };

function fixture() {
  const row = {
    id: '22222222-2222-4222-8222-222222222222',
    courseId: '33333333-3333-4333-8333-333333333333',
    chapterId: '44444444-4444-4444-8444-444444444444',
    lessonId: '55555555-5555-4555-8555-555555555555',
    placement: 'LESSON',
    title: 'Published quiz',
    instructorId: owner.id,
    policy: {
      quizType: 'GRADED',
      durationSeconds: 60,
      passingScorePercent: 70,
      maxAttempts: 2,
      requiredForCompletion: true,
      shuffleQuestions: false,
      shuffleChoices: false,
      reviewPolicy: 'AFTER_SUBMISSION',
    },
    status: 'PUBLISHED',
    assessmentVersion: 1,
    version: 2,
  } as Quiz;
  const findOneBy = jest.fn(async () => row);
  const findOne = jest.fn(async () => row);
  const save = jest.fn(async (quiz: Quiz) => quiz);
  const repository = { findOneBy, findOne, save };
  const manager = {
    getRepository: (entity: unknown) =>
      entity === Quiz ? repository : undefined,
    transaction: (run: (manager: unknown) => Promise<unknown>) => run(manager),
  };
  const requirePreviewAccess = jest.fn(async () => undefined);
  const service = new QuizService(
    { findOneBy, manager } as never,
    { requirePreviewAccess } as never,
  );
  return { row, service, findOne, save, requirePreviewAccess };
}

describe('archive quiz', () => {
  it('moves only a published quiz to archived and increases its version', async () => {
    const f = fixture();
    const result = await f.service.archive(
      f.row.id,
      { expectedVersion: 2 },
      owner,
      context,
    );
    expect(result).toMatchObject({
      status: 'ARCHIVED',
      version: 3,
      assessmentVersion: 1,
    });
    expect(f.requirePreviewAccess).toHaveBeenCalledWith(
      f.row.courseId,
      context,
    );
    expect(f.findOne).toHaveBeenCalledWith({
      where: { id: f.row.id },
      lock: { mode: 'pessimistic_write' },
    });
    expect(f.save).toHaveBeenCalledTimes(1);
  });

  it.each(['DRAFT', 'ARCHIVED'] as const)(
    'rejects %s without changing it',
    async (status) => {
      const f = fixture();
      f.row.status = status;
      await expect(
        f.service.archive(f.row.id, { expectedVersion: 2 }, owner, context),
      ).rejects.toMatchObject({
        response: { code: 'INVALID_QUIZ_TRANSITION' },
      });
      expect(f.save).not.toHaveBeenCalled();
    },
  );

  it('rejects a stale version and a different instructor', async () => {
    const f = fixture();
    await expect(
      f.service.archive(f.row.id, { expectedVersion: 1 }, owner, context),
    ).rejects.toMatchObject({ response: { code: 'VERSION_CONFLICT' } });
    await expect(
      f.service.archive(
        f.row.id,
        { expectedVersion: 2 },
        { ...owner, id: '66666666-6666-4666-8666-666666666666' },
        context,
      ),
    ).rejects.toMatchObject({ response: { code: 'NOT_COURSE_OWNER' } });
    expect(f.save).not.toHaveBeenCalled();
  });

  it('rechecks the state after acquiring the database lock', async () => {
    const f = fixture();
    f.findOne.mockImplementationOnce(async () => {
      f.row.status = 'ARCHIVED';
      return f.row;
    });
    await expect(
      f.service.archive(f.row.id, { expectedVersion: 2 }, owner, context),
    ).rejects.toMatchObject({ response: { code: 'INVALID_QUIZ_TRANSITION' } });
    expect(f.save).not.toHaveBeenCalled();
  });
});
