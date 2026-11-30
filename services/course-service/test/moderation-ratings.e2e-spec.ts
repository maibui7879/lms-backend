import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { getMockUser } from '@lms/auth';
import { parseContract } from '@lms/contracts';
import { HttpExceptionFilter } from '../src/common/http-exception.filter';
import { requestContext } from '../src/common/request-context';
import { ModerationController } from '../src/modules/moderation/moderation.controller';
import { ModerationService } from '../src/modules/moderation/moderation.service';
import { EnrollmentOutboxEvent } from '../src/modules/outbox/enrollment-outbox.entity';

describe('Course moderation and learner reviews (HTTP, repository doubles)', () => {
  const previous = { ...process.env };
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const reviewId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const now = new Date('2026-11-30T00:00:00Z');
  let app: INestApplication;
  let course: Record<string, unknown>;
  const reviews = {
    findOneBy: jest.fn(),
    findAndCount: jest.fn(),
    find: jest.fn(),
    create: jest.fn((value: unknown) => value),
    save: jest.fn(),
    delete: jest.fn(),
  };
  const manager = {
    findOne: jest.fn(),
    findOneBy: jest.fn(),
    save: jest.fn(),
    getRepository: jest.fn(() => reviews),
  };
  const database = {
    transaction: jest.fn(async (work) => work(manager)),
    getRepository: jest.fn(() => reviews),
  };

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.MOCK_AUTH = 'true';
    const module = await Test.createTestingModule({
      controllers: [ModerationController],
      providers: [
        ModerationService,
        { provide: DataSource, useValue: database },
      ],
    }).compile();
    app = module.createNestApplication();
    app.use(requestContext);
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    course = {
      id,
      instructorId: getMockUser('instructorA').id,
      title: 'Test moderation',
      description: 'Course description',
      thumbnailUrl: null,
      status: 'PUBLISHED',
      moderationStatus: 'ACTIVE',
      version: 2,
      contentVersion: 1,
      createdAt: now,
      updatedAt: now,
    };
    manager.findOne.mockImplementation(async () => course);
    manager.findOneBy.mockResolvedValue({ status: 'ACTIVE' });
    manager.save.mockImplementation(async (_entity, value) => value);
    reviews.findOneBy.mockResolvedValue(null);
    reviews.find.mockResolvedValue([]);
    reviews.save.mockImplementation(async (value) => ({
      id: reviewId,
      ...value,
      createdAt: now,
      updatedAt: now,
    }));
    reviews.delete.mockResolvedValue({ affected: 1 });
  });

  afterAll(async () => {
    await app?.close();
    process.env = previous;
  });

  it('requires login and admin privileges for moderation', async () => {
    const path = `/api/v1/admin/courses/${id}/suspend`;
    const body = { reason: 'Policy violation', expectedVersion: 2 };
    await request(app.getHttpServer()).post(path).send(body).expect(401);
    await request(app.getHttpServer())
      .post(path)
      .set('x-mock-user', 'instructorA')
      .send(body)
      .expect(403);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('suspends then restores without changing publication or content version', async () => {
    const result = await request(app.getHttpServer())
      .post(`/api/v1/admin/courses/${id}/suspend`)
      .set('x-mock-user', 'adminA')
      .send({ reason: 'Policy violation', expectedVersion: 2 })
      .expect(201);
    parseContract('CourseData', result.body.data);
    expect(result.body.data).toMatchObject({
      moderationStatus: 'SUSPENDED',
      status: 'PUBLISHED',
      version: 3,
      contentVersion: 1,
    });
    expect(manager.save).toHaveBeenCalledWith(
      EnrollmentOutboxEvent,
      expect.objectContaining({
        event: expect.objectContaining({
          payload: expect.objectContaining({
            type: 'COURSE_SUSPENDED',
            message: 'Policy violation',
            recipient: { kind: 'USER', userId: getMockUser('instructorA').id },
          }),
        }),
      }),
    );
    const restored = await request(app.getHttpServer())
      .post(`/api/v1/admin/courses/${id}/unsuspend`)
      .set('x-mock-user', 'adminA')
      .send({ reason: 'Issue fixed', expectedVersion: 3 })
      .expect(201);
    expect(restored.body.data).toMatchObject({
      moderationStatus: 'ACTIVE',
      version: 4,
    });
  });

  it('rejects blank reasons, stale versions and invalid IDs', async () => {
    const path = `/api/v1/admin/courses/${id}/suspend`;
    await request(app.getHttpServer())
      .post(path)
      .set('x-mock-user', 'adminA')
      .send({ reason: ' ', expectedVersion: 2 })
      .expect(400);
    await request(app.getHttpServer())
      .post(path)
      .set('x-mock-user', 'adminA')
      .send({ reason: 'Policy', expectedVersion: 1 })
      .expect(409);
    await request(app.getHttpServer())
      .post('/api/v1/admin/courses/invalid/suspend')
      .set('x-mock-user', 'adminA')
      .send({ reason: 'Policy', expectedVersion: 2 })
      .expect(400);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('creates a validated own review and cannot impersonate a reviewer', async () => {
    const path = `/api/v1/courses/${id}/learner-reviews`;
    const response = await request(app.getHttpServer())
      .post(path)
      .set('x-mock-user', 'studentA')
      .send({ rating: 5, comment: 'Helpful' })
      .expect(201);
    parseContract('CourseRatingReviewData', response.body.data);
    expect(response.body.data.userId).toBe(getMockUser('studentA').id);
    await request(app.getHttpServer())
      .post(path)
      .set('x-mock-user', 'studentA')
      .send({ rating: 5, userId: getMockUser('studentB').id })
      .expect(400);
    await request(app.getHttpServer())
      .post(path)
      .set('x-mock-user', 'instructorA')
      .send({ rating: 5 })
      .expect(403);
  });

  it('requires enrollment and constrains ratings to integer stars 1..5', async () => {
    const path = `/api/v1/courses/${id}/learner-reviews`;
    await request(app.getHttpServer())
      .post(path)
      .set('x-mock-user', 'studentA')
      .send({ rating: 6 })
      .expect(400);
    manager.findOneBy.mockResolvedValue(null);
    await request(app.getHttpServer())
      .post(path)
      .set('x-mock-user', 'studentA')
      .send({ rating: 4 })
      .expect(403);
  });

  it('returns 404 for public reviews and rating of a suspended course', async () => {
    await request(app.getHttpServer())
      .get(`/api/v1/courses/${id}/rating`)
      .expect(404);
    await request(app.getHttpServer())
      .get(`/api/v1/courses/${id}/learner-reviews`)
      .expect(404);
    expect(reviews.findOneBy).toHaveBeenCalledWith({
      id,
      status: 'PUBLISHED',
      moderationStatus: 'ACTIVE',
    });
  });

  it('allows an author to get, edit and delete only their own review', async () => {
    const userId = getMockUser('studentA').id;
    reviews.findOneBy.mockResolvedValue({
      id: reviewId,
      courseId: id,
      userId,
      rating: 4,
      comment: 'Helpful',
      createdAt: now,
      updatedAt: now,
    });
    const path = `/api/v1/courses/${id}/learner-reviews/me`;
    const found = await request(app.getHttpServer())
      .get(path)
      .set('x-mock-user', 'studentA')
      .expect(200);
    parseContract('CourseRatingReviewData', found.body.data);
    const updated = await request(app.getHttpServer())
      .patch(path)
      .set('x-mock-user', 'studentA')
      .send({ rating: 3, comment: 'Updated' })
      .expect(200);
    expect(updated.body.data).toMatchObject({
      rating: 3,
      comment: 'Updated',
      userId,
    });
    await request(app.getHttpServer())
      .delete(path)
      .set('x-mock-user', 'studentA')
      .expect(204);
    expect(reviews.delete).toHaveBeenCalledWith({ courseId: id, userId });
  });

  it('lists public learner reviews using the separate rating contract', async () => {
    const review = {
      id: reviewId,
      courseId: id,
      userId: getMockUser('studentA').id,
      rating: 5,
      comment: 'Helpful',
      createdAt: now,
      updatedAt: now,
    };
    reviews.findOneBy.mockResolvedValue(course);
    reviews.findAndCount.mockResolvedValue([[review], 1]);
    const result = await request(app.getHttpServer())
      .get(`/api/v1/courses/${id}/learner-reviews?page=1&limit=10`)
      .expect(200);
    expect(result.body.data).toMatchObject({ total: 1, page: 1, limit: 10 });
    parseContract('CourseRatingReviewData', result.body.data.items[0]);
  });

  it('allows only admins to inspect the moderation detail', async () => {
    reviews.findOneBy.mockResolvedValue(course);
    const path = `/api/v1/admin/courses/${id}`;
    await request(app.getHttpServer())
      .get(path)
      .set('x-mock-user', 'studentA')
      .expect(403);
    const result = await request(app.getHttpServer())
      .get(path)
      .set('x-mock-user', 'adminA')
      .expect(200);
    parseContract('AdminModeratedCourseData', result.body.data);
  });
});
