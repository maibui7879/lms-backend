import { ForbiddenException } from '@nestjs/common';
import type { AuthUser, CreateQuizRequest } from '@lms/contracts';
import type { Repository } from 'typeorm';
import type {
  CourseClient,
  CourseRequestContext,
} from '../../integrations/course.client';
import { Quiz } from './entities/quiz.entity';
import { QuizService } from './quiz.service';

const courseId = '11111111-1111-4111-8111-111111111111';
const chapterId = '22222222-2222-4222-8222-222222222222';
const lessonId = '33333333-3333-4333-8333-333333333333';
const instructorId = '44444444-4444-4444-8444-444444444444';
const quizId = '55555555-5555-4555-8555-555555555555';
const request: CreateQuizRequest = {
  courseId,
  chapterId,
  lessonId,
  placement: 'LESSON',
  title: 'Lesson quiz',
  policy: {
    quizType: 'GRADED',
    durationSeconds: 900,
    passingScorePercent: 70,
    maxAttempts: 2,
    requiredForCompletion: true,
    shuffleQuestions: false,
    shuffleChoices: false,
    reviewPolicy: 'AFTER_SUBMISSION',
  },
};
const instructor: AuthUser = {
  id: instructorId,
  email: 'instructor@example.test',
  role: 'INSTRUCTOR',
  status: 'ACTIVE',
};
const context: CourseRequestContext = {
  authorization: 'Bearer user.jwt.token',
  requestId: 'request-123',
};
//đây
describe('QuizService.create', () => {
  const requireQuizPlacement = jest.fn();
  const repositoryCreate = jest.fn();
  const repositorySave = jest.fn();
  const course = {
    requireQuizPlacement,
  } as unknown as CourseClient;
  const quizzes = {
    create: repositoryCreate,
    save: repositorySave,
  } as unknown as Repository<Quiz>;
  const service = new QuizService(quizzes, course);

  beforeEach(() => {
    jest.clearAllMocks();
    repositoryCreate.mockImplementation((values) => values);
    repositorySave.mockImplementation(async (values) => ({
      ...values,
      id: quizId,
    }));
  });

  it('creates a DRAFT owned by the authenticated instructor and returns contract data', async () => {
    const result = await service.create(request, instructor, context);

    expect(requireQuizPlacement).toHaveBeenCalledWith(request, context);
    expect(repositoryCreate).toHaveBeenCalledWith({
      ...request,
      instructorId,
      status: 'DRAFT',
      assessmentVersion: 1,
      version: 1,
    });
    expect(result).toEqual({
      ...request,
      id: quizId,
      instructorId,
      status: 'DRAFT',
      assessmentVersion: 1,
      version: 1,
    });
  });

  it('rejects non-instructors before Course or database calls', async () => {
    await expect(
      service.create(request, { ...instructor, role: 'STUDENT' }, context),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(requireQuizPlacement).not.toHaveBeenCalled();
    expect(repositorySave).not.toHaveBeenCalled();
  });

  it('rejects inactive instructors before Course or database calls', async () => {
    await expect(
      service.create(request, { ...instructor, status: 'INACTIVE' }, context),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(requireQuizPlacement).not.toHaveBeenCalled();
    expect(repositoryCreate).not.toHaveBeenCalled();
    expect(repositorySave).not.toHaveBeenCalled();
  });

  it('persists and returns the immutable authoring revision', async () => {
    const revisionId = '66666666-6666-4666-8666-666666666666';
    const result = await service.create(
      { ...request, revisionId },
      instructor,
      context,
    );
    expect(repositoryCreate).toHaveBeenCalledWith(
      expect.objectContaining({ revisionId }),
    );
    expect(result.revisionId).toBe(revisionId);
  });

  it('does not persist if Course cannot verify ownership or placement', async () => {
    requireQuizPlacement.mockRejectedValueOnce(new Error('Course unavailable'));

    await expect(service.create(request, instructor, context)).rejects.toThrow(
      'Course unavailable',
    );
    expect(repositorySave).not.toHaveBeenCalled();
  });
});

describe('QuizService.get', () => {
  const findOneBy = jest.fn();
  const requireLearnerQuizAccess = jest.fn();
  const requirePreviewAccess = jest.fn();
  const service = new QuizService(
    { findOneBy } as unknown as Repository<Quiz>,
    {
      requireLearnerQuizAccess,
      requirePreviewAccess,
    } as unknown as CourseClient,
  );
  const student: AuthUser = { ...instructor, id: courseId, role: 'STUDENT' };

  beforeEach(() => {
    jest.resetAllMocks();
    findOneBy.mockResolvedValue({
      ...request,
      id: quizId,
      instructorId,
      status: 'PUBLISHED',
      assessmentVersion: 1,
      version: 2,
      questions: [{ correctChoiceIds: ['secret'] }],
    });
  });

  it('checks enrollment and returns only contract metadata', async () => {
    const data = await service.get(quizId, student, context);
    expect(requireLearnerQuizAccess).toHaveBeenCalledWith(
      data,
      student.id,
      context,
    );
    expect(data).not.toHaveProperty('questions');
    expect(data).not.toHaveProperty('correctChoiceIds');
  });

  it.each(['DRAFT', 'ARCHIVED'])(
    'blocks student metadata for %s',
    async (status) => {
      findOneBy.mockResolvedValue({
        ...request,
        id: quizId,
        instructorId,
        status,
        assessmentVersion: 1,
        version: 1,
      });
      await expect(service.get(quizId, student, context)).rejects.toMatchObject(
        { response: { code: 'QUIZ_NOT_AVAILABLE' } },
      );
      expect(requireLearnerQuizAccess).not.toHaveBeenCalled();
    },
  );

  it('allows verified owner preview of a draft', async () => {
    findOneBy.mockResolvedValue({
      ...request,
      id: quizId,
      instructorId,
      status: 'DRAFT',
      assessmentVersion: 1,
      version: 1,
    });
    expect((await service.get(quizId, instructor, context)).status).toBe(
      'DRAFT',
    );
    expect(requirePreviewAccess).toHaveBeenCalledWith(courseId, context, false);
  });

  it('propagates access provider failure instead of exposing metadata', async () => {
    requireLearnerQuizAccess.mockRejectedValue(new Error('Course unavailable'));
    await expect(service.get(quizId, student, context)).rejects.toThrow(
      'Course unavailable',
    );
  });
});

it('restricts the editor to the active quiz owner and verifies course access', async () => {
  const row = {
    ...request,
    id: quizId,
    instructorId,
    status: 'DRAFT',
    assessmentVersion: 1,
    version: 1,
  };
  const find = jest.fn().mockResolvedValue([]);
  const quizEditor = jest.fn().mockResolvedValue({ course: { id: courseId } });
  const service = new QuizService(
    {
      findOneBy: jest.fn().mockResolvedValue(row),
      manager: { getRepository: () => ({ find }) },
    } as never,
    { quizEditor } as never,
  );
  for (const viewer of [
    { ...instructor, id: courseId },
    { ...instructor, role: 'STUDENT' as const },
    { ...instructor, status: 'INACTIVE' as const },
  ]) {
    await expect(
      service.editor(quizId, viewer, context),
    ).rejects.toBeInstanceOf(ForbiddenException);
  }
  expect(find).not.toHaveBeenCalled();
  expect(quizEditor).not.toHaveBeenCalled();
  await expect(
    service.editor(quizId, instructor, context),
  ).resolves.toMatchObject({
    quiz: { id: quizId },
    questions: [],
    authoring: { course: { id: courseId } },
  });
  find.mockResolvedValueOnce(Array(101).fill({}));
  await expect(
    service.editor(quizId, instructor, context),
  ).resolves.not.toHaveProperty('questions');
  quizEditor.mockRejectedValueOnce(new ForbiddenException());
  await expect(
    service.editor(quizId, instructor, context),
  ).rejects.toBeInstanceOf(ForbiddenException);
});
