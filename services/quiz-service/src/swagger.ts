import type { INestApplication } from '@nestjs/common';
import {
  DocumentBuilder,
  SwaggerModule,
  type OpenAPIObject,
} from '@nestjs/swagger';
import quizContract from '@lms/contracts/openapi/quiz.json';

export function setupSwagger(app: INestApplication): OpenAPIObject {
  const swaggerConfig = new DocumentBuilder()
    .setTitle('LMS Quiz Service API')
    .setDescription('Quiz authoring, attempt and grading service')
    .setVersion('1.0')
    .setOpenAPIVersion(quizContract.openapi)
    .addBearerAuth(undefined, 'bearerAuth')
    .build();
  const document = SwaggerModule.createDocument(app, swaggerConfig);
  const quizPath = '/api/v1/quizzes';
  const getQuiz = document.paths['/api/v1/quizzes/{id}']?.get;
  if (getQuiz) {
    Object.assign(getQuiz, quizContract.paths['/api/v1/quizzes/{id}'].get);
  }
  const listInstructorQuizzes = document.paths['/api/v1/quizzes/mine']?.get;
  if (listInstructorQuizzes) {
    const contract = quizContract.paths['/api/v1/quizzes/mine'].get;
    const { responses, ...operation } = contract;
    Object.assign(listInstructorQuizzes, operation);
    listInstructorQuizzes.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '200'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
    document.components ??= {};
    document.components.schemas = Object.assign(
      {},
      document.components.schemas,
      quizContract.components.schemas,
    );
  }
  const createQuiz = document.paths[quizPath]?.post;

  if (createQuiz) {
    const contract = quizContract.paths[quizPath].post;
    const { responses, ...operation } = contract;
    Object.assign(createQuiz, operation);
    createQuiz.responses = {
      ...Object.fromEntries(
        Object.entries(responses)
          .filter(([status]) => status !== '201')
          .map(([status, response]) => [
            status,
            {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
          ]),
      ),
      '201': responses['201'],
    };
    document.components ??= {};
    // The generated contract uses OpenAPI 3.1 JSON Schema keywords.
    document.components.schemas = Object.assign(
      {},
      document.components.schemas,
      quizContract.components.schemas,
    );
  }

  const updateQuiz = document.paths['/api/v1/quizzes/{id}']?.patch;
  if (updateQuiz) {
    const contract = quizContract.paths['/api/v1/quizzes/{id}'].patch;
    const { responses, ...operation } = contract;
    Object.assign(updateQuiz, operation);
    updateQuiz.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '200'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
  }

  const deleteQuiz = document.paths['/api/v1/quizzes/{id}']?.delete;
  if (deleteQuiz) {
    const contract = quizContract.paths['/api/v1/quizzes/{id}'].delete;
    const { responses, ...operation } = contract;
    Object.assign(deleteQuiz, operation);
    deleteQuiz.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '204'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
  }

  const publishQuiz = document.paths['/api/v1/quizzes/{id}/publish']?.post;
  if (publishQuiz) {
    const contract = quizContract.paths['/api/v1/quizzes/{id}/publish'].post;
    const { responses, ...operation } = contract;
    Object.assign(publishQuiz, operation);
    publishQuiz.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '200'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
  }

  const archiveQuiz = document.paths['/api/v1/quizzes/{id}/archive']?.post;
  if (archiveQuiz) {
    const contract = quizContract.paths['/api/v1/quizzes/{id}/archive'].post;
    const { responses, ...operation } = contract;
    Object.assign(archiveQuiz, operation);
    archiveQuiz.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '200'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
  }

  const createQuestion = document.paths['/api/v1/quizzes/{id}/questions']?.post;
  const listQuestions = document.paths['/api/v1/quizzes/{id}/questions']?.get;
  if (listQuestions) {
    const contract = quizContract.paths['/api/v1/quizzes/{id}/questions'].get;
    const { responses, ...operation } = contract;
    Object.assign(listQuestions, operation);
    listQuestions.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '200'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
  }
  if (createQuestion) {
    const contract = quizContract.paths['/api/v1/quizzes/{id}/questions'].post;
    const { responses, ...operation } = contract;
    Object.assign(createQuestion, operation);
    createQuestion.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '201'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
    document.components ??= {};
    document.components.schemas = Object.assign(
      {},
      document.components.schemas,
      quizContract.components.schemas,
    );
  }

  const updateQuestion = document.paths['/api/v1/questions/{id}']?.patch;
  if (updateQuestion) {
    const contract = quizContract.paths['/api/v1/questions/{id}'].patch;
    const { responses, ...operation } = contract;
    Object.assign(updateQuestion, operation);
    updateQuestion.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '200'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
  }

  const deleteQuestion = document.paths['/api/v1/questions/{id}']?.delete;
  if (deleteQuestion) {
    const contract = quizContract.paths['/api/v1/questions/{id}'].delete;
    const { responses, ...operation } = contract;
    Object.assign(deleteQuestion, operation);
    deleteQuestion.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '204'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
  }

  const startAttempt = document.paths['/api/v1/quizzes/{id}/attempts']?.post;
  if (startAttempt) {
    const contract = quizContract.paths['/api/v1/quizzes/{id}/attempts'].post;
    const { responses, ...operation } = contract;
    Object.assign(startAttempt, operation);
    startAttempt.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '201'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
    document.components ??= {};
    document.components.schemas = Object.assign(
      {},
      document.components.schemas,
      quizContract.components.schemas,
    );
  }

  const saveAnswers = document.paths['/api/v1/attempts/{id}/answers']?.put;
  if (saveAnswers) {
    const contract = quizContract.paths['/api/v1/attempts/{id}/answers'].put;
    const { responses, ...operation } = contract;
    Object.assign(saveAnswers, operation);
    saveAnswers.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '200'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
    document.components ??= {};
    document.components.schemas = Object.assign(
      {},
      document.components.schemas,
      quizContract.components.schemas,
    );
  }

  const submitAttempt = document.paths['/api/v1/attempts/{id}/submit']?.post;
  if (submitAttempt) {
    const contract = quizContract.paths['/api/v1/attempts/{id}/submit'].post;
    const { responses, ...operation } = contract;
    Object.assign(submitAttempt, operation);
    submitAttempt.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '200'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
    document.components ??= {};
    document.components.schemas = Object.assign(
      {},
      document.components.schemas,
      quizContract.components.schemas,
    );
  }

  const getAttempt = document.paths['/api/v1/attempts/{id}']?.get;
  if (getAttempt) {
    const contract = quizContract.paths['/api/v1/attempts/{id}'].get;
    const { responses, ...operation } = contract;
    Object.assign(getAttempt, operation);
    getAttempt.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '200'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
    document.components ??= {};
    document.components.schemas = Object.assign(
      {},
      document.components.schemas,
      quizContract.components.schemas,
    );
  }

  const listMyAttempts = document.paths['/api/v1/attempts/me']?.get;
  if (listMyAttempts) {
    const contract = quizContract.paths['/api/v1/attempts/me'].get;
    const { responses, ...operation } = contract;
    Object.assign(listMyAttempts, operation);
    listMyAttempts.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '200'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
    document.components ??= {};
    document.components.schemas = Object.assign(
      {},
      document.components.schemas,
      quizContract.components.schemas,
    );
  }

  const getQuizResult = document.paths['/api/v1/attempts/{id}/result']?.get;
  if (getQuizResult) {
    const contract = quizContract.paths['/api/v1/attempts/{id}/result'].get;
    const { responses, ...operation } = contract;
    Object.assign(getQuizResult, operation);
    getQuizResult.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '200'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
    document.components ??= {};
    document.components.schemas = Object.assign(
      {},
      document.components.schemas,
      quizContract.components.schemas,
    );
  }

  const getQuizReview = document.paths['/api/v1/attempts/{id}/review']?.get;
  if (getQuizReview) {
    const contract = quizContract.paths['/api/v1/attempts/{id}/review'].get;
    const { responses, ...operation } = contract;
    Object.assign(getQuizReview, operation);
    getQuizReview.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '200'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
    document.components ??= {};
    document.components.schemas = Object.assign(
      {},
      document.components.schemas,
      quizContract.components.schemas,
    );
  }

  const getQuizStatistics =
    document.paths['/api/v1/quizzes/{id}/statistics']?.get;
  if (getQuizStatistics) {
    const contract = quizContract.paths['/api/v1/quizzes/{id}/statistics'].get;
    const { responses, ...operation } = contract;
    Object.assign(getQuizStatistics, operation);
    getQuizStatistics.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '200'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
    document.components ??= {};
    document.components.schemas = Object.assign(
      {},
      document.components.schemas,
      quizContract.components.schemas,
    );
  }

  const listLearnerAssessments =
    document.paths['/api/v1/courses/{id}/assessments']?.get;
  if (listLearnerAssessments) {
    const contract = quizContract.paths['/api/v1/courses/{id}/assessments'].get;
    const { responses, ...operation } = contract;
    Object.assign(listLearnerAssessments, operation);
    listLearnerAssessments.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '200'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
    document.components ??= {};
    document.components.schemas = Object.assign(
      {},
      document.components.schemas,
      quizContract.components.schemas,
    );
  }

  for (const path of [
    '/api/v1/internal/attempts/{id}/graded',
    '/api/v1/internal/attempts/{id}/access',
    '/api/v1/internal/quizzes/{id}/recommendation-context',
    '/api/v1/internal/courses/{id}/assessments',
  ] as const) {
    const endpoint = document.paths[path]?.get;
    if (!endpoint) continue;
    const contract = quizContract.paths[path].get;
    const { responses, ...operation } = contract;
    Object.assign(endpoint, operation);
    endpoint.responses = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [
        status,
        status === '200'
          ? response
          : {
              ...response,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ApiErrorResponse' },
                },
              },
            },
      ]),
    );
    document.components ??= {};
    document.components.schemas = Object.assign(
      {},
      document.components.schemas,
      quizContract.components.schemas,
    );
  }

  SwaggerModule.setup('docs', app, document, {
    jsonDocumentUrl: 'docs-json',
    customSiteTitle: 'LMS Quiz Service API',
  });

  return document;
}
