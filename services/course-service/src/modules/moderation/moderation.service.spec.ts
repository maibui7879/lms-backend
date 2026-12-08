import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type { AuthUser } from '@lms/contracts';
import { DataSource, QueryFailedError } from 'typeorm';
import { Course } from '../courses/entities/course.entity';
import { Enrollment } from '../enrollments/entities/enrollment.entity';
import { EnrollmentOutboxEvent } from '../outbox/enrollment-outbox.entity';
import { EnrollmentsService } from '../enrollments/enrollments.service';
import { CoursesService } from '../courses/courses.service';
import { CourseModerationAudit } from './entities';
import { ModerationService } from './moderation.service';
import { pagination, reviewInput, text } from './validation';

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const student = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  role: 'STUDENT',
  status: 'ACTIVE',
} as AuthUser;
const admin = { ...student, role: 'ADMIN' } as AuthUser;
const course = () => ({
  id,
  instructorId: id,
  status: 'PUBLISHED',
  moderationStatus: 'ACTIVE',
  version: 2,
  contentVersion: 4,
  createdAt: new Date(),
  updatedAt: new Date(),
});

describe('course moderation and learner reviews', () => {
  const repo = {
    findOneBy: jest.fn(),
    findAndCount: jest.fn(),
    save: jest.fn(),
    create: jest.fn((v) => v),
    delete: jest.fn(),
  };
  const manager = {
    findOne: jest.fn(),
    findOneBy: jest.fn(),
    save: jest.fn(),
    getRepository: jest.fn(() => repo),
  };
  const db = {
    getRepository: jest.fn(() => repo),
    transaction: jest.fn(async (work) => work(manager)),
  };
  const service = new ModerationService(db as unknown as DataSource);
  beforeEach(() => {
    jest.clearAllMocks();
    manager.findOne.mockResolvedValue(course());
    manager.findOneBy.mockResolvedValue({ status: 'ACTIVE' });
    repo.findOneBy.mockResolvedValue(null);
    repo.save.mockImplementation(async (v) => ({
      ...v,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));
    manager.save.mockImplementation(async (_target, v) => v);
  });

  it.each([0, 6, 2.5, '5', null])('rejects invalid rating %s', (rating) => {
    expect(() => reviewInput({ rating })).toThrow();
  });
  it('validates text and rejects unknown fields and unbounded paging', () => {
    expect(text(' policy ', 2000)).toBe('policy');
    expect(() => text(` ${'a'.repeat(2000)} `, 2000)).toThrow();
    expect(reviewInput({ rating: 5, comment: ' good ' })).toEqual({
      rating: 5,
      comment: 'good',
    });
    expect(() => reviewInput({ rating: 5, userId: id })).toThrow();
    expect(() => pagination({ limit: 101 })).toThrow();
  });
  it('requires an active admin and reason before persistence', async () => {
    await expect(
      service.moderate(
        id,
        true,
        { reason: 'policy', expectedVersion: 2 },
        student,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.moderate(id, true, { reason: ' ', expectedVersion: 2 }, admin),
    ).rejects.toThrow();
    expect(db.transaction).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    'writes moderation, audit and notification in one transaction (%s)',
    async (suspended) => {
      manager.findOne.mockResolvedValue({
        ...course(),
        moderationStatus: suspended ? 'ACTIVE' : 'SUSPENDED',
      });
      const result = await service.moderate(
        id,
        suspended,
        { reason: 'policy', expectedVersion: 2 },
        admin,
      );
      expect(result.moderationStatus).toBe(suspended ? 'SUSPENDED' : 'ACTIVE');
      expect(result.status).toBe('PUBLISHED');
      expect(manager.findOne).toHaveBeenCalledWith(
        Course,
        expect.objectContaining({ lock: { mode: 'pessimistic_write' } }),
      );
      expect(manager.save).toHaveBeenCalledWith(
        CourseModerationAudit,
        expect.objectContaining({ actorId: admin.id, reason: 'policy' }),
      );
      expect(manager.save).toHaveBeenCalledWith(
        EnrollmentOutboxEvent,
        expect.objectContaining({
          event: expect.objectContaining({
            payload: expect.objectContaining({
              type: suspended ? 'COURSE_SUSPENDED' : 'COURSE_UNSUSPENDED',
            }),
          }),
        }),
      );
    },
  );
  it('propagates outbox failure to roll back the moderation transaction', async () => {
    manager.save.mockImplementation(async (entity, value) => {
      if (entity === EnrollmentOutboxEvent)
        throw new Error('outbox unavailable');
      return value;
    });
    await expect(
      service.moderate(
        id,
        true,
        { reason: 'policy', expectedVersion: 2 },
        admin,
      ),
    ).rejects.toThrow('outbox unavailable');
  });
  it('rejects repeated suspension', async () => {
    manager.findOne.mockResolvedValue({
      ...course(),
      moderationStatus: 'SUSPENDED',
    });
    await expect(
      service.moderate(
        id,
        true,
        { reason: 'policy', expectedVersion: 2 },
        admin,
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(manager.save).not.toHaveBeenCalled();
  });
  it('requires enrollment and rejects owner reviews', async () => {
    await expect(
      service.writeReview(id, { rating: 5 }, { ...student, id }, false),
    ).rejects.toBeInstanceOf(ForbiddenException);
    manager.findOneBy.mockResolvedValue(null);
    await expect(
      service.writeReview(id, { rating: 5 }, student, false),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(repo.save).not.toHaveBeenCalled();
  });
  it('creates own review using authenticated identity and current enrollment', async () => {
    const review = await service.writeReview(
      id,
      { rating: 4, comment: 'Helpful' },
      student,
      false,
    );
    expect(review).toMatchObject({
      courseId: id,
      userId: student.id,
      rating: 4,
    });
    expect(manager.findOneBy).toHaveBeenCalledWith(
      Enrollment,
      expect.objectContaining({ userId: student.id, courseId: id }),
    );
  });
  it('enforces one review and maps a concurrent unique constraint failure', async () => {
    repo.findOneBy.mockResolvedValue({ id });
    await expect(
      service.writeReview(id, { rating: 4 }, student, false),
    ).rejects.toBeInstanceOf(ConflictException);
    repo.findOneBy.mockResolvedValue(null);
    repo.save.mockRejectedValueOnce(
      new QueryFailedError(
        'insert',
        [],
        Object.assign(new Error('duplicate'), { code: '23505' }),
      ),
    );
    await expect(
      service.writeReview(id, { rating: 4 }, student, false),
    ).rejects.toBeInstanceOf(ConflictException);
  });
  it('scopes review update and deletion to the authenticated user', async () => {
    repo.findOneBy.mockResolvedValue({ id: 'review' });
    await service.writeReview(id, { rating: 3 }, student, true);
    expect(repo.findOneBy).toHaveBeenCalledWith({
      courseId: id,
      userId: student.id,
    });
    repo.delete.mockResolvedValue({ affected: 1 });
    await service.deleteReview(id, student);
    expect(repo.delete).toHaveBeenCalledWith({
      courseId: id,
      userId: student.id,
    });
  });
  it('hides reviews and rating for non-public courses', async () => {
    await expect(service.reviews(id, {})).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.rating(id)).rejects.toBeInstanceOf(NotFoundException);
    expect(repo.findOneBy).toHaveBeenCalledWith({
      id,
      status: 'PUBLISHED',
      moderationStatus: 'ACTIVE',
    });
  });
  it('blocks new enrollment while suspended', async () => {
    const enrollments = new EnrollmentsService(
      {
        manager: {
          transaction: async (work: (m: unknown) => unknown) =>
            work({
              getRepository: () => ({
                findOne: async () => ({
                  ...course(),
                  moderationStatus: 'SUSPENDED',
                }),
              }),
            }),
        },
      } as never,
      {} as never,
      {} as never,
    );
    await expect(enrollments.create(id, student)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });
  it('keeps suspended enrolled learning pinned to its enrolled revision', async () => {
    const courses = new CoursesService(
      {
        findOneBy: async () => ({ ...course(), moderationStatus: 'SUSPENDED' }),
      } as never,
      { find: async () => [] } as never,
      { find: async () => [] } as never,
      { find: async () => [] } as never,
      { findOneBy: async () => ({ contentVersion: 2 }) } as never,
      { findOneBy: async () => ({ id: 'pinned' }) } as never,
    );
    expect(await courses.outline(id, student)).toMatchObject({
      revisionId: 'pinned',
      contentVersion: 2,
    });
  });
  it('checks expectedVersion under the course lock before writing', async () => {
    await expect(
      service.moderate(
        id,
        true,
        { reason: 'policy', expectedVersion: 1 },
        admin,
      ),
    ).rejects.toMatchObject({
      response: { code: 'VERSION_CONFLICT', details: { currentVersion: 2 } },
    });
    expect(manager.save).not.toHaveBeenCalled();
    await expect(
      service.moderate(id, true, { reason: 'policy' }, admin),
    ).rejects.toThrow();
  });
  it('only accepts published review writes, including suspended enrolled courses', async () => {
    manager.findOne.mockResolvedValue({ ...course(), status: 'DRAFT' });
    await expect(
      service.writeReview(id, { rating: 5 }, student, false),
    ).rejects.toBeInstanceOf(ConflictException);
    manager.findOne.mockResolvedValue({
      ...course(),
      moderationStatus: 'SUSPENDED',
    });
    const result = await service.writeReview(id, { rating: 5 }, student, false);
    expect(typeof result.createdAt).toBe('string');
    expect(Object.keys(result).sort()).toEqual(
      [
        'id',
        'courseId',
        'userId',
        'rating',
        'comment',
        'createdAt',
        'updatedAt',
      ].sort(),
    );
  });
  it('filters public listing/search/detail by ACTIVE moderation', async () => {
    const repository = {
      findAndCount: jest.fn().mockResolvedValue([[], 0]),
      findOneBy: jest.fn().mockResolvedValue(null),
    };
    const courses = new CoursesService(
      repository as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await courses.list({ search: 'test' });
    const filters = repository.findAndCount.mock.calls[0]![0].where;
    expect(filters).toHaveLength(2);
    expect(
      filters.every(
        (where: { moderationStatus: string }) =>
          where.moderationStatus === 'ACTIVE',
      ),
    ).toBe(true);
    await expect(courses.get(id)).rejects.toBeInstanceOf(NotFoundException);
    expect(repository.findOneBy).toHaveBeenCalledWith({
      id,
      status: 'PUBLISHED',
      moderationStatus: 'ACTIVE',
    });
  });
  it.each([null, '4.5'])(
    'returns aggregate average %s with numeric count',
    async (averageRating) => {
      repo.findOneBy.mockResolvedValue(course());
      const builder = {
        innerJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        getRawOne: jest.fn().mockResolvedValue({
          averageRating,
          reviewCount: averageRating ? '2' : '0',
        }),
      };
      db.getRepository
        .mockReturnValueOnce(repo)
        .mockReturnValueOnce({ createQueryBuilder: () => builder } as never);
      expect(await service.rating(id)).toEqual({
        averageRating: averageRating ? 4.5 : null,
        reviewCount: averageRating ? 2 : 0,
      });
    },
  );
});
