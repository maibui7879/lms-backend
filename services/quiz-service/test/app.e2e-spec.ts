import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppController } from '../src/app.controller';
import { AppService } from '../src/app.service';
import { TerminusModule, TypeOrmHealthIndicator } from '@nestjs/terminus';
import { HealthController } from '../src/health/health.controller';
import { setupSwagger } from '../src/swagger';
import { QuizController } from '../src/modules/quiz/quiz.controller';
import { QuizService } from '../src/modules/quiz/quiz.service';
import { QuizAttemptController } from '../src/modules/quiz-attempt/quiz-attempt.controller';
import { QuizAttemptService } from '../src/modules/quiz-attempt/quiz-attempt.service';
import { QuizAnswerController } from '../src/modules/quiz-attempt/quiz-answer.controller';
import { QuizAuthGuard } from '../src/common/auth/quiz-auth.guard';
import { QuizStatisticController } from '../src/modules/quiz-statistic/quiz-statistic.controller';
import { QuizStatisticInternalController } from '../src/modules/quiz-statistic/quiz-statistic-internal.controller';
import { QuizStatisticService } from '../src/modules/quiz-statistic/quiz-statistic.service';
import { QuizInternalController } from '../src/modules/quiz-attempt/quiz-internal.controller';
import { QuizInternalService } from '../src/modules/quiz-attempt/quiz-internal.service';
import { InternalServiceGuard } from '../src/common/auth/internal-service.guard';

describe('AppController (e2e)', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [TerminusModule],
      controllers: [
        AppController,
        HealthController,
        QuizController,
        QuizAttemptController,
        QuizAnswerController,
        QuizStatisticController,
        QuizStatisticInternalController,
        QuizInternalController,
      ],
      providers: [
        AppService,
        {
          provide: QuizService,
          useValue: { create: jest.fn(), archive: jest.fn() },
        },
        {
          provide: QuizAttemptService,
          useValue: {
            start: jest.fn(),
            get: jest.fn(),
            getResult: jest.fn(),
            getReview: jest.fn(),
            listMine: jest.fn(),
            saveAnswers: jest.fn(),
            submit: jest.fn(),
          },
        },
        {
          provide: QuizStatisticService,
          useValue: {
            listLearnerAssessments: jest.fn(),
            listLearnerAssessmentsInternal: jest.fn(),
          },
        },
        {
          provide: QuizInternalService,
          useValue: {
            attemptAccess: jest.fn(),
            gradedAssessment: jest.fn(),
            recommendationContext: jest.fn(),
          },
        },
        InternalServiceGuard,
        {
          provide: TypeOrmHealthIndicator,
          useValue: {
            pingCheck: jest.fn().mockResolvedValue({
              database: { status: 'up' },
            }),
          },
        },
      ],
    })
      .overrideGuard(QuizAuthGuard)
      .useValue({
        canActivate: (context: ExecutionContext) => {
          context.switchToHttp().getRequest<{ user?: unknown }>().user = {
            id: '11111111-1111-4111-8111-111111111111',
            email: 'student@example.com',
            role: 'STUDENT',
            status: 'ACTIVE',
          };
          return true;
        },
      })
      .compile();

    app = moduleFixture.createNestApplication();
    setupSwagger(app);
    await app.init();
  });

  it('/ (GET)', () => {
    return request(app.getHttpServer())
      .get('/')
      .expect(200)
      .expect('Hello World!');
  });

  it('/health (GET)', () => {
    return request(app.getHttpServer())
      .get('/health')
      .expect(200)
      .expect((response) => {
        expect(response.body.status).toBe('ok');
      });
  });

  it('rejects internal Quiz reads without a service token', async () => {
    await request(app.getHttpServer())
      .get(
        '/api/v1/internal/attempts/11111111-1111-4111-8111-111111111111/graded',
      )
      .expect(401);
    await request(app.getHttpServer())
      .get(
        '/api/v1/internal/attempts/11111111-1111-4111-8111-111111111111/access',
      )
      .expect(401);
    await request(app.getHttpServer())
      .get(
        '/api/v1/internal/quizzes/11111111-1111-4111-8111-111111111111/recommendation-context',
      )
      .expect(401);
    await request(app.getHttpServer())
      .get(
        '/api/v1/internal/courses/11111111-1111-4111-8111-111111111111/assessments',
      )
      .expect(401);
  });

  it('/api/v1/attempts/me (GET) matches the history route and parses pagination', () => {
    const listMine = jest.spyOn(app.get(QuizAttemptService), 'listMine');
    listMine.mockResolvedValue({ items: [], page: 2, limit: 5, total: 0 });
    return request(app.getHttpServer())
      .get('/api/v1/attempts/me?page=2&limit=5')
      .expect(200)
      .expect((response) => {
        expect(response.body.data).toEqual({
          items: [],
          page: 2,
          limit: 5,
          total: 0,
        });
        expect(listMine).toHaveBeenCalledWith(
          { page: 2, limit: 5 },
          expect.objectContaining({
            id: '11111111-1111-4111-8111-111111111111',
          }),
        );
      });
  });

  it('/api/v1/courses/:id/assessments (GET) parses pagination', () => {
    const list = jest.spyOn(
      app.get(QuizStatisticService),
      'listLearnerAssessments',
    );
    list.mockResolvedValue({ items: [], page: 2, limit: 5, total: 0 });
    return request(app.getHttpServer())
      .get(
        '/api/v1/courses/22222222-2222-4222-8222-222222222222/assessments?page=2&limit=5',
      )
      .expect(200)
      .expect((response) => {
        expect(response.body.data).toEqual({
          items: [],
          page: 2,
          limit: 5,
          total: 0,
        });
        expect(list).toHaveBeenCalledWith(
          '22222222-2222-4222-8222-222222222222',
          { page: 2, limit: 5 },
          expect.objectContaining({
            id: '11111111-1111-4111-8111-111111111111',
          }),
          expect.objectContaining({ requestId: expect.any(String) }),
        );
      });
  });

  it('/docs-json (GET)', () => {
    return request(app.getHttpServer())
      .get('/docs-json')
      .expect(200)
      .expect((response) => {
        expect(response.body.info.title).toBe('LMS Quiz Service API');
        expect(response.body.components.securitySchemes).toHaveProperty(
          'bearerAuth',
        );
        expect(response.body.paths['/health'].get).toBeDefined();
        const operation = response.body.paths['/api/v1/quizzes'].post;
        const archive =
          response.body.paths['/api/v1/quizzes/{id}/archive'].post;
        expect(archive.operationId).toBe('archiveQuiz');
        expect(
          archive.requestBody.content['application/json'].schema.$ref,
        ).toBe('#/components/schemas/VersionRequest');
        expect(
          archive.responses['200'].content['application/json'].schema.properties
            .data.$ref,
        ).toBe('#/components/schemas/QuizData');
        expect(operation.operationId).toBe('createQuiz');
        const courseAssessments =
          response.body.paths['/api/v1/courses/{id}/assessments'].get;
        expect(courseAssessments.operationId).toBe('listLearnerAssessments');
        expect(
          courseAssessments.responses['200'].content['application/json'].schema
            .properties.data.properties.items.items.$ref,
        ).toBe('#/components/schemas/LearnerAssessmentSummary');
        expect(operation.security).toEqual([{ bearerAuth: [] }]);
        expect(
          operation.requestBody.content['application/json'].schema.$ref,
        ).toBe('#/components/schemas/CreateQuizRequest');
        expect(
          operation.responses['201'].content['application/json'].schema
            .properties,
        ).toEqual({
          data: { $ref: '#/components/schemas/QuizData' },
          meta: { $ref: '#/components/schemas/ApiMeta' },
        });
        expect(Object.keys(operation.responses)).toEqual([
          '201',
          '400',
          '401',
          '403',
          '404',
          '409',
          '422',
          '503',
          '504',
        ]);
        expect(
          operation.responses['422'].content['application/json'].schema.$ref,
        ).toBe('#/components/schemas/ApiErrorResponse');

        const start = response.body.paths['/api/v1/quizzes/{id}/attempts'].post;
        expect(start.operationId).toBe('startAttempt');
        expect(start.parameters).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              name: 'Idempotency-Key',
              required: true,
            }),
          ]),
        );
        expect(start.requestBody.content['application/json'].schema.$ref).toBe(
          '#/components/schemas/StartAttemptRequest',
        );
        expect(Object.keys(start.responses)).toEqual([
          '201',
          '400',
          '401',
          '403',
          '404',
          '409',
          '422',
          '503',
          '504',
        ]);
        expect(
          start.responses['201'].content['application/json'].schema.properties
            .data.$ref,
        ).toBe('#/components/schemas/StartAttemptData');
        expect(
          start.responses['409'].content['application/json'].schema.$ref,
        ).toBe('#/components/schemas/ApiErrorResponse');
        const save = response.body.paths['/api/v1/attempts/{id}/answers'].put;
        expect(save.operationId).toBe('saveAnswers');
        const submit = response.body.paths['/api/v1/attempts/{id}/submit'].post;
        const getAttempt = response.body.paths['/api/v1/attempts/{id}'].get;
        const getResult =
          response.body.paths['/api/v1/attempts/{id}/result'].get;
        const getReview =
          response.body.paths['/api/v1/attempts/{id}/review'].get;
        const mine = response.body.paths['/api/v1/attempts/me'].get;
        const statistics =
          response.body.paths['/api/v1/quizzes/{id}/statistics'].get;
        const attemptAccess =
          response.body.paths['/api/v1/internal/attempts/{id}/access'].get;
        const gradedAssessment =
          response.body.paths['/api/v1/internal/attempts/{id}/graded'].get;
        const internalAssessments =
          response.body.paths['/api/v1/internal/courses/{id}/assessments'].get;
        const recommendationContext =
          response.body.paths[
            '/api/v1/internal/quizzes/{id}/recommendation-context'
          ].get;
        expect(attemptAccess.operationId).toBe('getAttemptAccess');
        expect(gradedAssessment.operationId).toBe('getAssessmentSummary');
        expect(internalAssessments.operationId).toBe('getLearnerAssessments');
        expect(
          gradedAssessment.responses['200'].content['application/json'].schema
            .properties.data.$ref,
        ).toBe('#/components/schemas/GradedAssessmentSummary');
        expect(
          internalAssessments.responses['200'].content['application/json']
            .schema.properties.data.properties.items.items.$ref,
        ).toBe('#/components/schemas/LearnerAssessmentSummary');
        expect(recommendationContext.operationId).toBe(
          'getQuizRecommendationContext',
        );
        expect(
          recommendationContext.responses['200'].content['application/json']
            .schema.properties.data.$ref,
        ).toBe('#/components/schemas/QuizRecommendationContext');
        expect(statistics.operationId).toBe('getQuizStatistics');
        expect(
          statistics.responses['200'].content['application/json'].schema
            .properties.data.$ref,
        ).toBe('#/components/schemas/QuizStatisticsData');
        expect(mine.operationId).toBe('listMyAttempts');
        expect(mine.parameters).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: 'quizId', in: 'query' }),
            expect.objectContaining({ name: 'page', in: 'query' }),
            expect.objectContaining({ name: 'limit', in: 'query' }),
          ]),
        );
        expect(
          mine.responses['200'].content['application/json'].schema.properties
            .data.properties.items.items.$ref,
        ).toBe('#/components/schemas/QuizAttemptSummaryData');
        expect(getReview.operationId).toBe('getQuizReview');
        expect(
          response.body.components.schemas.QuestionReviewData.required,
        ).toEqual(expect.arrayContaining(['type', 'prompt', 'choices']));
        expect(
          getReview.responses['200'].content['application/json'].schema
            .properties.data.$ref,
        ).toBe('#/components/schemas/QuizReviewData');
        expect(getResult.operationId).toBe('getQuizResult');
        expect(
          getResult.responses['200'].content['application/json'].schema
            .properties.data.$ref,
        ).toBe('#/components/schemas/QuizResultV2Data');
        expect(getAttempt.operationId).toBe('getAttempt');
        expect(
          getAttempt.responses['200'].content['application/json'].schema
            .properties.data.$ref,
        ).toBe('#/components/schemas/StartAttemptData');
        expect(submit.operationId).toBe('submitAttempt');
        expect(submit.parameters).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              name: 'Idempotency-Key',
              required: true,
            }),
          ]),
        );
        expect(
          submit.responses['200'].content['application/json'].schema.properties
            .data.$ref,
        ).toBe('#/components/schemas/QuizResultV2Data');
        expect(save.requestBody.content['application/json'].schema.$ref).toBe(
          '#/components/schemas/SaveAnswersRequest',
        );
        expect(
          save.responses['200'].content['application/json'].schema.properties
            .data.$ref,
        ).toBe('#/components/schemas/QuizAttemptData');
      });
  });

  afterEach(async () => {
    await app.close();
  });
});
