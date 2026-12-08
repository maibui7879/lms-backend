import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { DataSource, QueryFailedError } from 'typeorm';
import request from 'supertest';
import { getMockUser } from '@lms/auth';
import { CourseReportsController } from '../src/modules/course-reports/course-reports.controller';
import { CourseReportsService } from '../src/modules/course-reports/course-reports.service';
import {
  CourseReport,
  CourseReportAction,
} from '../src/modules/course-reports/course-report.entity';
import { Course } from '../src/modules/courses/entities/course.entity';
import { EnrollmentOutboxEvent } from '../src/modules/outbox/enrollment-outbox.entity';
import { HttpExceptionFilter } from '../src/common/http-exception.filter';
import { requestContext } from '../src/common/request-context';

describe('Course reports HTTP (transaction test double)', () => {
  let app: INestApplication;
  const oldEnv = { ...process.env };
  const courseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const reportId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let reports: CourseReport[], actions: unknown[], events: unknown[];
  let failOutbox: boolean;
  const course = {
    id: courseId,
    instructorId: getMockUser('instructorA').id,
    status: 'PUBLISHED',
    moderationStatus: 'SUSPENDED',
  };
  const repository = {
    findOneBy: jest.fn(
      async ({ id }) => reports.find((r) => r.id === id) ?? null,
    ),
    findAndCount: jest.fn(async ({ where, skip, take }) => {
      const rows = reports.filter((r) =>
        Object.entries(where).every(
          ([key, value]) => r[key as keyof CourseReport] === value,
        ),
      );
      return [rows.slice(skip, skip + take), rows.length];
    }),
  };
  const db = {
    getRepository: () => repository,
    transaction: async (work: (manager: unknown) => Promise<unknown>) => {
      const stagedReports = reports.map((r) => Object.assign({}, r)),
        stagedActions: unknown[] = [],
        stagedEvents: unknown[] = [];
      const manager = {
        findOne: async (
          entity: unknown,
          { where }: { where: { id: string } },
        ) =>
          entity === Course
            ? where.id === courseId
              ? course
              : null
            : (stagedReports.find((r) => r.id === where.id) ?? null),
        create: (_entity: unknown, value: unknown) => value,
        save: async (entity: unknown, value: Record<string, unknown>) => {
          if (entity === EnrollmentOutboxEvent) {
            if (failOutbox) throw new Error('outbox unavailable');
            stagedEvents.push(value);
            return value;
          }
          if (entity === CourseReportAction) {
            stagedActions.push(value);
            return value;
          }
          const existing = stagedReports.find((r) => r.id === value.id);
          if (
            !existing &&
            stagedReports.some(
              (r) =>
                r.courseId === value.courseId &&
                r.reporterId === value.reporterId &&
                ['PENDING', 'IN_REVIEW'].includes(r.status),
            )
          )
            throw new QueryFailedError(
              'insert',
              [],
              Object.assign(new Error(), {
                code: '23505',
                constraint: 'UQ_course_reports_unresolved',
              }),
            );
          const saved = {
            id: reportId,
            createdAt: new Date('2026-11-30T00:00:00Z'),
            ...value,
            updatedAt: new Date(),
          } as unknown as CourseReport;
          if (existing) stagedReports[stagedReports.indexOf(existing)] = saved;
          else stagedReports.push(saved);
          return saved;
        },
      };
      const result = await work(manager);
      reports = stagedReports;
      actions.push(...stagedActions);
      events.push(...stagedEvents);
      return result;
    },
  };
  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.MOCK_AUTH = 'true';
    const module = await Test.createTestingModule({
      controllers: [CourseReportsController],
      providers: [CourseReportsService, { provide: DataSource, useValue: db }],
    }).compile();
    app = module.createNestApplication();
    app.use(requestContext);
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();
  });
  afterAll(async () => {
    await app?.close();
    process.env = oldEnv;
  });
  beforeEach(() => {
    reports = [];
    actions = [];
    events = [];
    failOutbox = false;
    course.status = 'PUBLISHED';
    course.moderationStatus = 'SUSPENDED';
    jest.clearAllMocks();
  });
  const create = () =>
    request(app.getHttpServer())
      .post(`/api/v1/courses/${courseId}/reports`)
      .set('x-mock-user', 'studentA')
      .send({ reason: 'Sensitive reason', description: 'Sensitive details' });
  it('submits a suspended published course report and returns only the DTO', async () => {
    const response = await create().expect(201);
    expect(response.body.data).toMatchObject({
      courseId,
      reporterId: getMockUser('studentA').id,
      status: 'PENDING',
      resolution: null,
      version: 1,
      resolvedAt: null,
    });
    expect(typeof response.body.data.createdAt).toBe('string');
    expect(response.body.meta.requestId).toBeDefined();
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('Sensitive');
    expect(course.moderationStatus).toBe('SUSPENDED');
  });
  it('rejects unauthenticated, owner, unpublished, invalid and duplicate submissions', async () => {
    await request(app.getHttpServer())
      .post(`/api/v1/courses/${courseId}/reports`)
      .send({ reason: 'x' })
      .expect(401);
    await request(app.getHttpServer())
      .post(`/api/v1/courses/${courseId}/reports`)
      .set('x-mock-user', 'instructorA')
      .send({ reason: 'x' })
      .expect(403);
    await request(app.getHttpServer())
      .post(`/api/v1/courses/${courseId}/reports`)
      .set('x-mock-user', 'studentA')
      .send({ reason: ' ' })
      .expect(400);
    course.status = 'DRAFT';
    await create().expect(404);
    course.status = 'PUBLISHED';
    await create().expect(201);
    await create().expect(409);
  });
  it('returns own reports and guards all admin endpoints', async () => {
    await create().expect(201);
    const own = await request(app.getHttpServer())
      .get('/api/v1/reports/me?page=1&limit=10')
      .set('x-mock-user', 'studentA')
      .expect(200);
    expect(own.body.data).toMatchObject({ total: 1, page: 1, limit: 10 });
    const other = await request(app.getHttpServer())
      .get('/api/v1/reports/me')
      .set('x-mock-user', 'instructorB')
      .expect(200);
    expect(other.body.data.total).toBe(0);
    await request(app.getHttpServer())
      .get('/api/v1/admin/course-reports')
      .set('x-mock-user', 'studentA')
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/v1/admin/course-reports/${reportId}`)
      .set('x-mock-user', 'studentA')
      .expect(403);
    await request(app.getHttpServer())
      .patch(`/api/v1/admin/course-reports/${reportId}`)
      .set('x-mock-user', 'studentA')
      .send({ status: 'IN_REVIEW', expectedVersion: 1 })
      .expect(403);
    const queue = await request(app.getHttpServer())
      .get(`/api/v1/admin/course-reports?status=PENDING&courseId=${courseId}`)
      .set('x-mock-user', 'adminA')
      .expect(200);
    expect(queue.body.data.total).toBe(1);
  });
  it('records multiple status actions, version conflicts and immutable terminal decisions', async () => {
    await create().expect(201);
    await request(app.getHttpServer())
      .patch(`/api/v1/admin/course-reports/${reportId}`)
      .set('x-mock-user', 'adminA')
      .send({ status: 'IN_REVIEW', expectedVersion: 1 })
      .expect(200);
    await request(app.getHttpServer())
      .patch(`/api/v1/admin/course-reports/${reportId}`)
      .set('x-mock-user', 'adminA')
      .send({
        status: 'RESOLVED',
        resolution: 'Checked privately',
        expectedVersion: 1,
      })
      .expect(409);
    const result = await request(app.getHttpServer())
      .patch(`/api/v1/admin/course-reports/${reportId}`)
      .set('x-mock-user', 'adminA')
      .send({
        status: 'DISMISSED',
        resolution: 'Checked privately',
        expectedVersion: 2,
      })
      .expect(200);
    expect(result.body.data).toMatchObject({
      status: 'DISMISSED',
      version: 3,
      reviewedBy: getMockUser('adminA').id,
    });
    expect(result.body.data.resolvedAt).toBeTruthy();
    expect(actions).toEqual([
      expect.objectContaining({
        fromStatus: 'PENDING',
        toStatus: 'IN_REVIEW',
        version: 2,
      }),
      expect.objectContaining({
        fromStatus: 'IN_REVIEW',
        toStatus: 'DISMISSED',
        version: 3,
      }),
    ]);
    expect(events).toHaveLength(2);
    expect(JSON.stringify(events)).not.toContain('Checked privately');
    await request(app.getHttpServer())
      .patch(`/api/v1/admin/course-reports/${reportId}`)
      .set('x-mock-user', 'adminA')
      .send({ status: 'RESOLVED', resolution: 'Changed', expectedVersion: 3 })
      .expect(409);
  });
  it('rolls back report, action and notification on outbox failure', async () => {
    await create().expect(201);
    failOutbox = true;
    await request(app.getHttpServer())
      .patch(`/api/v1/admin/course-reports/${reportId}`)
      .set('x-mock-user', 'adminA')
      .send({ status: 'RESOLVED', resolution: 'Checked', expectedVersion: 1 })
      .expect(500);
    expect(reports[0].status).toBe('PENDING');
    expect(actions).toEqual([]);
    expect(events).toHaveLength(1);
  });
  it('rejects coercible statuses and unknown query filters', async () => {
    await create().expect(201);
    await request(app.getHttpServer())
      .patch(`/api/v1/admin/course-reports/${reportId}`)
      .set('x-mock-user', 'adminA')
      .send({ status: ['RESOLVED'], resolution: 'Checked', expectedVersion: 1 })
      .expect(400);
    await request(app.getHttpServer())
      .get('/api/v1/admin/course-reports?status=PENDING&status=IN_REVIEW')
      .set('x-mock-user', 'adminA')
      .expect(400);
    await request(app.getHttpServer())
      .get('/api/v1/admin/course-reports?status[value]=PENDING')
      .set('x-mock-user', 'adminA')
      .expect(400);
    await request(app.getHttpServer())
      .get('/api/v1/reports/me?reporterId=anyone')
      .set('x-mock-user', 'studentA')
      .expect(400);
  });
});
