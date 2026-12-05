import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { QuizController } from './quiz.controller';
import { QuizService } from './quiz.service';
import { setupSwagger } from '../../swagger';

describe('Quiz Swagger', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [QuizController],
      providers: [{ provide: QuizService, useValue: {} }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('documents instructor quiz list query parameters and contract response', () => {
    const document = setupSwagger(app);
    const operation = document.paths['/api/v1/quizzes/mine']?.get;

    expect(operation?.operationId).toBe('listInstructorQuizzes');
    expect(operation?.security).toEqual([{ bearerAuth: [] }]);
    expect(operation?.description).toContain('Course Service');
    expect(operation?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'search', in: 'query' }),
        expect.objectContaining({ name: 'courseId', in: 'query' }),
        expect.objectContaining({ name: 'page', in: 'query' }),
        expect.objectContaining({ name: 'limit', in: 'query' }),
      ]),
    );
    expect(operation?.responses?.['200']).toMatchObject({
      description: 'Thành công',
      content: { 'application/json': { schema: expect.any(Object) } },
    });
  });
});
