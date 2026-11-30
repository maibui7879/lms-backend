import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { QuizAuthModule } from '../../common/auth/quiz-auth.module';
import { HttpExceptionFilter } from '../../common/filters/http-exception.filter';
import { requestContext } from '../../common/middleware/request-context.middleware';
import { QuizAttemptController } from './quiz-attempt.controller';
import { QuizAnswerController } from './quiz-answer.controller';
import { QuizAttemptService } from './quiz-attempt.service';

const id = '55555555-5555-4555-8555-555555555555';

describe('startAttempt HTTP contract', () => {
  let app: INestApplication<App>;
  const start = jest.fn().mockResolvedValue({
    data: { attemptId: id },
    meta: { requestId: 'test' },
  });
  const submit = jest.fn().mockResolvedValue({
    data: { attemptId: id },
    meta: { requestId: 'test' },
  });
  const oldEnv = { node: process.env.NODE_ENV, mock: process.env.MOCK_AUTH };

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.MOCK_AUTH = 'true';
    const module = await Test.createTestingModule({
      imports: [QuizAuthModule],
      controllers: [QuizAttemptController, QuizAnswerController],
      providers: [{ provide: QuizAttemptService, useValue: { start, submit } }],
    }).compile();
    app = module.createNestApplication();
    app.use(requestContext);
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    if (oldEnv.node === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = oldEnv.node;
    if (oldEnv.mock === undefined) delete process.env.MOCK_AUTH;
    else process.env.MOCK_AUTH = oldEnv.mock;
  });

  beforeEach(() => start.mockClear());

  it('returns 200 for submit and idempotent replay, not the default POST 201', async () => {
    for (let n = 0; n < 2; n++)
      await request(app.getHttpServer())
        .post(`/api/v1/attempts/${id}/submit`)
        .set('x-mock-user', 'studentA')
        .set('Idempotency-Key', 'submit-once')
        .send({ expectedRevision: 1 })
        .expect(200);
  });

  it('accepts an empty body and the required idempotency key', async () => {
    await request(app.getHttpServer())
      .post(`/api/v1/quizzes/${id}/attempts`)
      .set('x-mock-user', 'studentA')
      .set('Idempotency-Key', 'begin-1')
      .send({})
      .expect(201);
    expect(start).toHaveBeenCalledWith(
      id,
      {},
      'begin-1',
      expect.objectContaining({ role: 'STUDENT' }),
      expect.any(Object),
    );
  });

  it('rejects a caller-supplied userId', async () => {
    await request(app.getHttpServer())
      .post(`/api/v1/quizzes/${id}/attempts`)
      .set('x-mock-user', 'studentA')
      .set('Idempotency-Key', 'begin-2')
      .send({ userId: '11111111-1111-4111-8111-111111111111' })
      .expect(400);
    expect(start).not.toHaveBeenCalled();
  });

  it('requires an idempotency key', async () => {
    await request(app.getHttpServer())
      .post(`/api/v1/quizzes/${id}/attempts`)
      .set('x-mock-user', 'studentA')
      .send({})
      .expect(400);
    expect(start).not.toHaveBeenCalled();
  });
});
