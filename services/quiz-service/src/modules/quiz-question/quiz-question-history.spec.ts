import {
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { AuthUser, CreateQuestionRequest } from '@lms/contracts';
import type { Repository } from 'typeorm';
import type { CourseClient } from '../../integrations/course.client';
import { QuizAuthGuard } from '../../common/auth/quiz-auth.guard';
import { Quiz } from '../quiz/entities/quiz.entity';
import { QuizQuestion } from './entities/quiz-question.entity';
import { QuizQuestionController } from './quiz-question.controller';
import { QuizQuestionService } from './quiz-question.service';

const quizId = '63007054-181a-4665-b5dd-2814ff115e04';
const owner: AuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'owner@example.test',
  role: 'INSTRUCTOR',
  status: 'ACTIVE',
};
const questionId = '22222222-2222-4222-8222-222222222222';
const body: CreateQuestionRequest = {
  type: 'SINGLE_CHOICE',
  prompt: 'Câu hỏi lịch sử',
  points: 2,
  skillIds: [],
  choices: [
    { id: '33333333-3333-4333-8333-333333333333', text: 'A' },
    { id: '44444444-4444-4444-8444-444444444444', text: 'B' },
  ],
  correctChoiceIds: ['33333333-3333-4333-8333-333333333333'],
  explanation: null,
};

describe('Historical Quiz question access (HTTP and service)', () => {
  let app: INestApplication;
  let actor: AuthUser;
  let quiz: Quiz;
  const findQuiz = jest.fn();
  const findQuestions = jest.fn();
  const findQuestion = jest.fn();
  const transaction = jest.fn();
  const preview = jest.fn();
  const placement = jest.fn();
  const course = {
    requirePreviewAccess: preview,
    requireQuizPlacement: placement,
  } as unknown as CourseClient;
  const service = new QuizQuestionService(
    { findOneBy: findQuiz } as unknown as Repository<Quiz>,
    {
      findAndCount: findQuestions,
      findOneBy: findQuestion,
      manager: { transaction },
    } as unknown as Repository<QuizQuestion>,
    course,
  );
  const url = `/api/v1/quizzes/${quizId}/questions`;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [QuizQuestionController],
      providers: [{ provide: QuizQuestionService, useValue: service }],
    })
      .overrideGuard(QuizAuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          context.switchToHttp().getRequest<{ user: AuthUser }>().user = actor;
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    app.useLogger(false);
    await app.init();
  });

  beforeEach(() => {
    jest.resetAllMocks();
    actor = { ...owner };
    quiz = Object.assign(new Quiz(), {
      id: quizId,
      courseId: '68832ab6-1adc-44ff-b1d0-6504071ad39f',
      chapterId: '299d6512-d181-4286-910f-8d24fdc0fac6',
      revisionId: null,
      lessonId: null,
      placement: 'SECTION_END',
      title: 'Kiểu dữ liệu đặc biệt',
      instructorId: owner.id,
      status: 'DRAFT',
      assessmentVersion: 1,
      version: 2,
      policy: { quizType: 'PRACTICE' },
    });
    findQuiz.mockResolvedValue(quiz);
    const savedQuestion = {
      ...body,
      id: questionId,
      quizId,
      points: '2',
      version: 1,
    };
    findQuestions.mockResolvedValue([[savedQuestion], 1]);
    findQuestion.mockResolvedValue(savedQuestion);
    preview.mockResolvedValue(undefined);
    placement.mockRejectedValue(
      new UnprocessableEntityException({
        code: 'INVALID_LESSON_RELATION',
        message: 'Chapter does not belong to the requested course',
      }),
    );
  });

  afterAll(async () => app.close());

  it.each(['DRAFT', 'PUBLISHED', 'ARCHIVED'] as const)(
    'returns 200 for the owner of a %s Quiz whose old chapter is absent from the current outline',
    async (status) => {
      quiz.status = status;
      const response = await request(app.getHttpServer())
        .get(url)
        .set('Authorization', 'Bearer test-owner')
        .set('X-Request-Id', 'historical-questions')
        .expect(200);
      expect(response.body.data.items).toEqual([
        { id: questionId, ...body, version: 1 },
      ]);
      expect(preview).toHaveBeenCalledWith(
        quiz.courseId,
        expect.objectContaining({ authorization: 'Bearer test-owner' }),
      );
      expect(placement).not.toHaveBeenCalled();
      expect(quiz.chapterId).toBe('299d6512-d181-4286-910f-8d24fdc0fac6');
      expect(transaction).not.toHaveBeenCalled();
    },
  );

  it('returns 403 for a different instructor before exposing any answer', async () => {
    actor.id = questionId;
    await request(app.getHttpServer()).get(url).expect(403);
    expect(preview).not.toHaveBeenCalled();
    expect(findQuestions).not.toHaveBeenCalled();
  });

  it('blocks students from reading question answers', async () => {
    actor.role = 'STUDENT';
    await request(app.getHttpServer()).get(url).expect(403);
    expect(findQuiz).not.toHaveBeenCalled();
    expect(findQuestions).not.toHaveBeenCalled();
  });

  it('allows admin preview without granting question editing', async () => {
    actor = { ...actor, id: questionId, role: 'ADMIN' };
    const response = await request(app.getHttpServer()).get(url).expect(200);
    expect(response.body.data.items[0].correctChoiceIds).toEqual(
      body.correctChoiceIds,
    );
    expect(preview).toHaveBeenCalledWith(
      quiz.courseId,
      expect.anything(),
      true,
    );
    await request(app.getHttpServer()).post(url).send(body).expect(403);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('returns 403 for an inactive instructor', async () => {
    actor.status = 'INACTIVE';
    await request(app.getHttpServer()).get(url).expect(403);
    expect(findQuestions).not.toHaveBeenCalled();
  });

  it('returns 404 when the Quiz does not exist', async () => {
    findQuiz.mockResolvedValue(null);
    await request(app.getHttpServer()).get(url).expect(404);
    expect(preview).not.toHaveBeenCalled();
    expect(findQuestions).not.toHaveBeenCalled();
  });

  it('keeps Course ownership mandatory even when the Quiz names this instructor', async () => {
    preview.mockRejectedValue(
      new ForbiddenException('Course ownership required'),
    );
    await request(app.getHttpServer()).get(url).expect(403);
    expect(findQuestions).not.toHaveBeenCalled();
  });

  it('fails closed when Course cannot verify ownership', async () => {
    preview.mockRejectedValue(
      new ServiceUnavailableException('Course unavailable'),
    );
    await request(app.getHttpServer()).get(url).expect(503);
    expect(findQuestions).not.toHaveBeenCalled();
  });

  it('preserves pagination and confines rows to the requested Quiz', async () => {
    await request(app.getHttpServer()).get(`${url}?page=2&limit=1`).expect(200);
    expect(findQuestions).toHaveBeenCalledWith({
      where: { quizId },
      order: { sortOrder: 'ASC', id: 'ASC' },
      skip: 1,
      take: 1,
    });
  });

  it('rejects invalid UUIDs before repository access', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/quizzes/not-a-uuid/questions')
      .expect(400);
    expect(findQuiz).not.toHaveBeenCalled();
  });

  async function mutate(operation: 'create' | 'update' | 'remove') {
    const context = { requestId: 'historical-mutation' };
    if (operation === 'create')
      return service.create(quizId, body, owner, context);
    if (operation === 'update')
      return service.update(
        questionId,
        { ...body, expectedVersion: 1 },
        owner,
        context,
      );
    return service.remove(questionId, { expectedVersion: 1 }, owner, context);
  }

  it.each(['create', 'update', 'remove'] as const)(
    'still requires a valid editable placement for %s',
    async (operation) => {
      await expect(mutate(operation)).rejects.toBeInstanceOf(
        UnprocessableEntityException,
      );
      expect(placement).toHaveBeenCalled();
      expect(preview).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    },
  );

  it.each(['create', 'update', 'remove'] as const)(
    'still blocks %s on a published Quiz even when Course accepts placement',
    async (operation) => {
      quiz.status = 'PUBLISHED';
      placement.mockResolvedValue(undefined);
      await expect(mutate(operation)).rejects.toBeInstanceOf(ConflictException);
      expect(transaction).not.toHaveBeenCalled();
    },
  );
});
