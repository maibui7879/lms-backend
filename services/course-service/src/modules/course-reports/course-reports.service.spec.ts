import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type { AuthUser } from '@lms/contracts';
import { DataSource, QueryFailedError } from 'typeorm';
import { Course } from '../courses/entities/course.entity';
import { EnrollmentOutboxEvent } from '../outbox/enrollment-outbox.entity';
import {
  CourseReport,
  CourseReportAction,
  type CourseReportStatus,
} from './course-report.entity';
import {
  CourseReportsService,
  courseReportData,
} from './course-reports.service';
import {
  createReportInput,
  reportQuery,
  updateReportInput,
} from './course-report.validation';

const courseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const reportId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const user = {
  id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  role: 'STUDENT',
  status: 'ACTIVE',
} as AuthUser;
const admin = {
  ...user,
  id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  role: 'ADMIN',
} as AuthUser;
const row = (status: CourseReportStatus = 'PENDING'): CourseReport => ({
  id: reportId,
  courseId,
  reporterId: user.id,
  reason: 'Private reason',
  description: 'Private description',
  status,
  resolution: null,
  reviewedBy: null,
  createdAt: new Date('2026-11-30T00:00:00Z'),
  updatedAt: new Date('2026-11-30T00:00:00Z'),
  resolvedAt: null,
  version: 1,
});

describe('course reports', () => {
  let committed: unknown[];
  let staged: unknown[];
  const repository = { findAndCount: jest.fn(), findOneBy: jest.fn() };
  const manager = {
    findOne: jest.fn(),
    create: jest.fn((_entity, value) => value),
    save: jest.fn(),
  };
  const db = {
    getRepository: jest.fn(() => repository),
    transaction: jest.fn(async (work) => {
      staged = [];
      const result = await work(manager);
      committed.push(...staged);
      return result;
    }),
  };
  const service = new CourseReportsService(db as unknown as DataSource);
  beforeEach(() => {
    jest.clearAllMocks();
    committed = [];
    staged = [];
    manager.findOne.mockImplementation(async (entity) =>
      entity === Course
        ? {
            id: courseId,
            instructorId: admin.id,
            status: 'PUBLISHED',
            moderationStatus: 'SUSPENDED',
          }
        : row(),
    );
    manager.save.mockImplementation(async (entity, value) => {
      const saved =
        entity === CourseReport ? Object.assign({}, row(), value) : value;
      staged.push(saved);
      return saved;
    });
    repository.findAndCount.mockResolvedValue([[row()], 1]);
    repository.findOneBy.mockResolvedValue(row());
  });
  it('allows any active non-owner, even without enrollment and while suspended', async () => {
    const result = await service.create(
      courseId,
      { reason: ' private ', description: ' detail ' },
      user,
    );
    expect(result).toMatchObject({
      reporterId: user.id,
      reason: 'private',
      description: 'detail',
      version: 1,
    });
    expect(committed).toHaveLength(2);
    expect(manager.findOne).toHaveBeenCalledTimes(1);
    expect(manager.findOne).toHaveBeenCalledWith(Course, {
      where: { id: courseId },
      lock: { mode: 'pessimistic_read' },
    });
    expect(manager.save).toHaveBeenCalledWith(
      EnrollmentOutboxEvent,
      expect.objectContaining({
        event: expect.objectContaining({
          payload: expect.objectContaining({
            recipient: { kind: 'ADMINS' },
            type: 'REPORT_SUBMITTED',
            courseId,
            resourceId: reportId,
            revisionId: null,
          }),
        }),
      }),
    );
    expect(JSON.stringify(committed[1])).not.toContain('private');
    expect(JSON.stringify(committed[1])).not.toContain('detail');
  });
  it('requires active identity, published course and non-ownership', async () => {
    await expect(
      service.create(
        courseId,
        { reason: 'r' },
        { ...user, status: 'INACTIVE' },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.create(courseId, { reason: 'r' }, admin),
    ).rejects.toBeInstanceOf(ForbiddenException);
    manager.findOne.mockResolvedValue({ status: 'DRAFT' });
    await expect(
      service.create(courseId, { reason: 'r' }, user),
    ).rejects.toBeInstanceOf(NotFoundException);
    manager.findOne.mockResolvedValue(null);
    await expect(
      service.create(courseId, { reason: 'r' }, user),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(committed).toEqual([]);
  });
  it('maps only the unresolved unique constraint to a duplicate report conflict', async () => {
    manager.save.mockRejectedValueOnce(
      new QueryFailedError(
        'insert',
        [],
        Object.assign(new Error(), {
          code: '23505',
          constraint: 'UQ_course_reports_unresolved',
        }),
      ),
    );
    await expect(
      service.create(courseId, { reason: 'r' }, user),
    ).rejects.toMatchObject({ response: { code: 'REPORT_ALREADY_PENDING' } });
    expect(committed).toEqual([]);
  });
  it.each(['create', 'update'])(
    'rolls back %s when the outbox fails',
    async (operation) => {
      manager.save.mockImplementation(async (entity, value) => {
        if (entity === EnrollmentOutboxEvent) throw new Error('outbox failed');
        const saved = Object.assign({}, row(), value);
        staged.push(saved);
        return saved;
      });
      const work =
        operation === 'create'
          ? service.create(courseId, { reason: 'r' }, user)
          : service.update(
              reportId,
              {
                status: 'RESOLVED',
                resolution: 'reviewed',
                expectedVersion: 1,
              },
              admin,
            );
      await expect(work).rejects.toThrow('outbox failed');
      expect(committed).toEqual([]);
    },
  );
  it('scopes own reports and admin filters with stable pagination', async () => {
    await service.mine({ page: '2', limit: '10' }, user);
    expect(repository.findAndCount).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { reporterId: user.id },
        skip: 10,
        take: 10,
        order: { createdAt: 'DESC', id: 'DESC' },
      }),
    );
    await service.list({ status: 'PENDING', courseId }, admin);
    expect(repository.findAndCount).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { status: 'PENDING', courseId } }),
    );
    await expect(service.list({}, user)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(service.detail(reportId, user)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(service.update(reportId, {}, user)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
  it.each([
    ['PENDING', 'IN_REVIEW'],
    ['PENDING', 'RESOLVED'],
    ['PENDING', 'DISMISSED'],
    ['IN_REVIEW', 'RESOLVED'],
    ['IN_REVIEW', 'DISMISSED'],
  ] as const)('allows %s -> %s and audits the decision', async (from, to) => {
    manager.findOne.mockResolvedValue(row(from));
    const result = await service.update(
      reportId,
      {
        status: to,
        expectedVersion: 1,
        ...(to !== 'IN_REVIEW' ? { resolution: 'Checked' } : {}),
      },
      admin,
    );
    expect(result).toMatchObject({
      status: to,
      reviewedBy: admin.id,
      version: 2,
    });
    expect(manager.findOne).toHaveBeenCalledWith(CourseReport, {
      where: { id: reportId },
      lock: { mode: 'pessimistic_write' },
    });
    expect(manager.save).toHaveBeenCalledWith(
      CourseReportAction,
      expect.objectContaining({
        fromStatus: from,
        toStatus: to,
        actorId: admin.id,
        version: 2,
      }),
    );
    if (to === 'IN_REVIEW') expect(result.resolvedAt).toBeNull();
    else {
      expect(typeof result.resolvedAt).toBe('string');
      expect(manager.save).toHaveBeenCalledWith(
        EnrollmentOutboxEvent,
        expect.objectContaining({
          event: expect.objectContaining({
            payload: expect.objectContaining({
              recipient: { kind: 'USER', userId: user.id },
              type: 'REPORT_RESOLVED',
              courseId,
              resourceId: reportId,
            }),
          }),
        }),
      );
      expect(JSON.stringify(committed[2])).not.toContain('Checked');
    }
    expect(committed).toHaveLength(to === 'IN_REVIEW' ? 2 : 3);
  });
  it.each(['RESOLVED', 'DISMISSED', 'IN_REVIEW'] as const)(
    'rejects immutable or repeated %s decisions',
    async (status) => {
      manager.findOne.mockResolvedValue(row(status));
      await expect(
        service.update(
          reportId,
          { status: 'IN_REVIEW', expectedVersion: 1 },
          admin,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(committed).toEqual([]);
    },
  );
  it('rejects stale versions and unknown reports before writing', async () => {
    await expect(
      service.update(
        reportId,
        { status: 'IN_REVIEW', expectedVersion: 2 },
        admin,
      ),
    ).rejects.toMatchObject({
      response: { code: 'VERSION_CONFLICT', details: { currentVersion: 1 } },
    });
    manager.findOne.mockResolvedValue(null);
    await expect(
      service.update(
        reportId,
        { status: 'IN_REVIEW', expectedVersion: 1 },
        admin,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(committed).toEqual([]);
  });
  it('maps only defined DTO fields with UTC timestamps', () => {
    const result = courseReportData(Object.assign(row(), { secret: true }));
    expect(result.createdAt).toBe('2026-11-30T00:00:00.000Z');
    expect(result).not.toHaveProperty('secret');
    expect(result.resolvedAt).toBeNull();
  });
  it.each(['STUDENT', 'INSTRUCTOR', 'ADMIN'] as const)(
    'permits active %s reporters who do not own the course',
    async (role) => {
      await expect(
        service.create(courseId, { reason: 'Course issue' }, { ...user, role }),
      ).resolves.toMatchObject({ status: 'PENDING' });
    },
  );
  it('rolls back an update if appending the status action fails', async () => {
    manager.save.mockImplementation(async (entity, value) => {
      if (entity === CourseReportAction) throw new Error('history unavailable');
      const saved = Object.assign({}, row(), value);
      staged.push(saved);
      return saved;
    });
    await expect(
      service.update(
        reportId,
        { status: 'RESOLVED', resolution: 'Checked', expectedVersion: 1 },
        admin,
      ),
    ).rejects.toThrow('history unavailable');
    expect(committed).toEqual([]);
    expect(manager.save).not.toHaveBeenCalledWith(
      EnrollmentOutboxEvent,
      expect.anything(),
    );
  });
  it('requires active personal/admin access and hides missing admin detail', async () => {
    await expect(
      service.mine({}, { ...user, status: 'INACTIVE' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.list({}, { ...admin, status: 'INACTIVE' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    repository.findOneBy.mockResolvedValueOnce(null);
    await expect(service.detail(reportId, admin)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('report validation', () => {
  it.each([['RESOLVED'], { status: 'RESOLVED' }, null, 42])(
    'rejects non-string update statuses',
    (status) =>
      expect(() =>
        updateReportInput({ status, resolution: 'Done', expectedVersion: 1 }),
      ).toThrow(),
  );
  it.each([['PENDING'], { status: 'PENDING' }, null, 42])(
    'rejects non-string query statuses',
    (status) => expect(() => reportQuery({ status }, true)).toThrow(),
  );
  it.each([
    { reason: '' },
    { reason: ' ' },
    { reason: 'a'.repeat(201) },
    { reason: 'r', description: 'a'.repeat(5001) },
    { reason: 'r', userId: courseId },
  ])('rejects invalid create payload', (value) =>
    expect(() => createReportInput(value)).toThrow(),
  );
  it.each([
    { status: 'RESOLVED', expectedVersion: 1 },
    { status: 'DISMISSED', resolution: ' ', expectedVersion: 1 },
    { status: 'PENDING', expectedVersion: 1 },
    { status: 'IN_REVIEW', expectedVersion: '1' },
    { status: 'IN_REVIEW', expectedVersion: 0 },
    { status: 'IN_REVIEW', expectedVersion: 1, resolution: 'a'.repeat(2001) },
  ])('rejects invalid admin payload', (value) =>
    expect(() => updateReportInput(value)).toThrow(),
  );
  it.each([
    { page: ['1'] },
    { limit: '101' },
    { page: '1.1' },
    { page: '' },
    { status: 'BAD' },
    { courseId: 'bad' },
  ])('rejects invalid query', (value) =>
    expect(() => reportQuery(value, true)).toThrow(),
  );
});
