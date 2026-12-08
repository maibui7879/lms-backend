import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { OpenAPIObject } from '@nestjs/swagger';
import { buildGatewayDocument } from './gateway-document';
import { gatewayRoutes } from '../routing/routes';

describe('Gateway documentation mirrors implemented routes', () => {
  const contract = JSON.parse(
    readFileSync(
      resolve(__dirname, '../../../../packages/contracts/openapi.json'),
      'utf8',
    ),
  ) as OpenAPIObject;

  it('documents report review unions and the implemented report access policies', () => {
    const document = buildGatewayDocument(contract);
    const create = document.paths['/api/v1/courses/{id}/reports']!.post!;
    expect(create.security).toEqual([{ bearerAuth: [] }]);
    expect(create.responses).toHaveProperty('201');
    expect(create.requestBody).toMatchObject({
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/CreateCourseReportRequest' },
        },
      },
    });
    expect(document.paths['/api/v1/reports/me']!.get!.security).toEqual([
      { bearerAuth: [] },
    ]);
    const update = document.paths['/api/v1/admin/course-reports/{id}']!.patch!;
    expect(update.description).toContain('ADMIN');
    expect(update.responses).toHaveProperty('200');
    expect(update.requestBody).toMatchObject({
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/UpdateCourseReportRequest' },
        },
      },
    });
    expect(
      document.components!.schemas!.CreateCourseReportRequest,
    ).toMatchObject({
      additionalProperties: false,
      required: ['reason'],
      properties: {
        reason: { minLength: 1, maxLength: 200, pattern: '\\S' },
        description: { maxLength: 5000 },
      },
    });
    expect(
      document.components!.schemas!.UpdateCourseReportRequest,
    ).toMatchObject({
      anyOf: expect.arrayContaining([
        expect.objectContaining({
          required: expect.arrayContaining([
            'status',
            'resolution',
            'expectedVersion',
          ]),
          properties: expect.objectContaining({
            resolution: {
              type: 'string',
              minLength: 1,
              maxLength: 2000,
              pattern: '\\S',
            },
          }),
        }),
      ]),
    });
    expect(
      document.paths['/api/v1/admin/course-reports']!.get!.parameters,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'status', in: 'query' }),
        expect.objectContaining({ name: 'courseId', in: 'query' }),
      ]),
    );
  });

  it('publishes course moderation validation and separates learner ratings from approval reviews', () => {
    const document = buildGatewayDocument(contract);
    const operation =
      document.paths['/api/v1/admin/courses/{id}/suspend']!.post!;
    expect(operation.security).toEqual([{ bearerAuth: [] }]);
    expect(operation.requestBody).toMatchObject({
      content: {
        'application/json': {
          schema: { $ref: '#/components/schemas/ModerateCourseRequest' },
        },
      },
    });
    expect(document.components!.schemas!.ModerateCourseRequest).toMatchObject({
      additionalProperties: false,
      required: expect.arrayContaining(['reason', 'expectedVersion']),
      properties: {
        reason: { minLength: 1, maxLength: 2000, pattern: '\\S' },
        expectedVersion: {
          type: 'integer',
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
        },
      },
    });
    expect(
      document.paths['/api/v1/courses/{id}/learner-reviews']!.get!.security,
    ).toEqual([]);
    expect(
      document.paths['/api/v1/courses/{id}/learner-reviews/me']!.get!.security,
    ).toEqual([{ bearerAuth: [] }]);
    expect(document.components!.schemas!.CourseRatingReviewData).toBeDefined();
  });

  it('documents every mapped operation and no planned or internal operation', () => {
    const document = buildGatewayDocument(contract);
    const operations = Object.values(document.paths).reduce(
      (count, methods) => count + Object.keys(methods ?? {}).length,
      0,
    );
    expect(operations).toBe(gatewayRoutes.length);
    for (const route of gatewayRoutes)
      expect(document.paths[route.path]?.[route.method as 'get']).toBeDefined();
    expect(document.paths['/api/v1/quizzes']?.post).toBeDefined();
    expect(document.paths['/api/v1/quizzes/{id}']?.get).toBeDefined();
    expect(document.paths['/api/v1/users/{id}/profile']?.get?.security).toEqual(
      [{ bearerAuth: [] }],
    );
    expect(
      document.paths['/api/v1/courses/{id}/assessments']?.get,
    ).toBeDefined();
    expect(
      document.paths['/api/v1/attempts/{id}/submit']?.post?.responses,
    ).toHaveProperty('200');
    for (const route of gatewayRoutes.filter(
      (entry) => entry.service === 'quiz',
    )) {
      expect(
        document.paths[route.path]?.[route.method as 'get']?.security,
      ).toEqual([{ bearerAuth: [] }]);
    }
    expect(
      Object.keys(document.paths).some((path) =>
        path.startsWith('/api/v1/internal/'),
      ),
    ).toBe(false);
  });

  it('includes Identity-only endpoints with request fields from implemented DTOs', () => {
    const document = buildGatewayDocument(contract);
    const operation = document.paths['/api/v1/auth/verify-email']!.post!;
    expect(operation.requestBody).toMatchObject({
      content: {
        'application/json': {
          schema: {
            required: ['email', 'otp'],
            properties: {
              email: { type: 'string', format: 'email' },
              otp: { type: 'string' },
            },
          },
        },
      },
    });
    expect(operation.security).toEqual([]);
    expect(document.paths['/api/v1/users/me/password']!.post).toBeDefined();
    expect(
      document.paths['/api/v1/users/me/role-requests']!.post?.requestBody,
    ).toMatchObject({
      content: { 'application/json': { schema: { required: ['reason'] } } },
    });
  });

  it('retains response schemas for matching implemented operations without mutating contracts', () => {
    const before = JSON.stringify(contract);
    const document = buildGatewayDocument(contract);
    expect(
      document.paths['/api/v1/notifications']!.get?.responses['200'],
    ).toHaveProperty('content');
    expect(JSON.stringify(contract)).toBe(before);
  });
});
