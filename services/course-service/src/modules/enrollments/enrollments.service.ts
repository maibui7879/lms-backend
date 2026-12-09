import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type {
  AuthUser,
  EnrollmentCheckData,
  EnrollmentRestartAvailability,
  EnrollmentSnapshotData,
  EnrolledCourseData,
  PageData,
  PageQuery,
} from '@lms/contracts';
import { EntityManager, In, QueryFailedError, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { EnrollmentOutboxService } from '../outbox/enrollment-outbox.service';
import { canLearn } from '@lms/auth';
import { Course } from '../courses/entities/course.entity';
import { courseData } from '../courses/courses.service';
import { Enrollment } from './entities/enrollment.entity';
import { CourseRevision } from '../course-revisions/entities/course-revision.entity';
import { CoursePatchNotice } from '../revision-metadata/entities';

@Injectable()
export class EnrollmentsService {
  constructor(
    @InjectRepository(Enrollment)
    private readonly enrollments: Repository<Enrollment>,
    @InjectRepository(Course)
    private readonly courses: Repository<Course>,
    private readonly outbox: EnrollmentOutboxService,
  ) {}

  async create(
    courseId: string,
    user: AuthUser,
    correlationId: string = randomUUID(),
  ): Promise<EnrollmentSnapshotData> {
    this.requireLearner(user);
    try {
      return await this.enrollments.manager.transaction(async (manager) => {
        const enrollments = manager.getRepository(Enrollment);
        const course = await manager.getRepository(Course).findOne({
          where: { id: courseId },
          lock: { mode: 'pessimistic_read' },
        });
        if (!course) throw new NotFoundException('Course not found');
        if (course.instructorId.toLowerCase() === user.id.toLowerCase())
          throw new ForbiddenException({
            code: 'FORBIDDEN',
            message: 'You cannot enroll in your own course',
            details: {},
          });
        if (course.moderationStatus === 'SUSPENDED')
          throw new ConflictException('Course is suspended');
        if (course.status !== 'PUBLISHED')
          throw new ConflictException({
            code: 'COURSE_NOT_PUBLISHED',
            message: 'Only published courses can be enrolled in',
            details: {},
          });

        const existing = await enrollments.findOneBy({
          courseId,
          userId: user.id,
          status: In(['ACTIVE', 'COMPLETED']),
        });
        if (existing)
          throw new ConflictException({
            code: 'ALREADY_ENROLLED',
            message: 'User is already enrolled in this course',
            details: {},
          });

        return this.createSnapshot(manager, course, user.id, correlationId);
      });
    } catch (error) {
      // The partial unique index also closes the concurrent-create race.
      if (error instanceof QueryFailedError) {
        const failure = error.driverError as {
          code?: string;
          constraint?: string;
        };
        if (
          failure.code === '23505' &&
          failure.constraint === 'IDX_enrollments_current_pair'
        )
          throw new ConflictException({
            code: 'ALREADY_ENROLLED',
            message: 'User is already enrolled in this course',
            details: {},
          });
      }
      throw error;
    }
  }

  async restartAvailability(
    courseId: string,
    user: AuthUser,
  ): Promise<EnrollmentRestartAvailability> {
    this.requireLearner(user);
    const [course, enrollment] = await Promise.all([
      this.courses.findOneBy({ id: courseId }),
      this.enrollments.findOneBy({
        courseId,
        userId: user.id,
        status: In(['ACTIVE', 'COMPLETED']),
      }),
    ]);
    if (
      !course ||
      !enrollment ||
      !(await this.hasNewerPatch(this.enrollments.manager, course, enrollment))
    )
      return { latest: null };
    return {
      latest: {
        enrollmentId: enrollment.id,
        contentVersion: course.contentVersion,
      },
    };
  }

  async restart(
    courseId: string,
    enrollmentId: string,
    user: AuthUser,
    correlationId: string,
  ): Promise<EnrollmentSnapshotData> {
    this.requireLearner(user);
    return this.enrollments.manager.transaction(async (manager) => {
      // Serializes replacement with publication and concurrent enrollment writes.
      const course = await manager.getRepository(Course).findOne({
        where: { id: courseId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!course) throw new NotFoundException('Course not found');
      const enrollments = manager.getRepository(Enrollment);
      const enrollment = await enrollments.findOne({
        where: {
          id: enrollmentId,
          courseId,
          userId: user.id,
          status: In(['ACTIVE', 'COMPLETED']),
        },
        lock: { mode: 'pessimistic_write' },
      });
      if (
        !enrollment ||
        !(await this.hasNewerPatch(manager, course, enrollment))
      )
        throw new ConflictException({
          code: 'VERSION_CONFLICT',
          message: 'No newer patch is available for this enrollment',
          details: {},
        });

      await enrollments.update(enrollment.id, { status: 'CANCELLED' });
      await this.outbox.cancelled(
        manager,
        {
          enrollmentId: enrollment.id,
          courseId,
          userId: user.id,
          cancelledAt: new Date().toISOString(),
        },
        correlationId,
      );
      return this.createSnapshot(manager, course, user.id, correlationId);
    });
  }

  private async hasNewerPatch(
    manager: EntityManager,
    course: Course,
    enrollment: Enrollment,
  ): Promise<boolean> {
    if (
      course.status !== 'PUBLISHED' ||
      course.moderationStatus === 'SUSPENDED' ||
      course.instructorId.toLowerCase() === enrollment.userId.toLowerCase() ||
      course.contentVersion <= enrollment.contentVersion
    )
      return false;
    return manager
      .createQueryBuilder(CoursePatchNotice, 'patch')
      .innerJoin(CourseRevision, 'revision', 'revision.id = patch.revisionId')
      .where('patch.courseId = :courseId', { courseId: course.id })
      .andWhere('revision.courseId = patch.courseId')
      .andWhere('revision.status = :status', { status: 'PUBLISHED' })
      .andWhere('revision.contentVersion > :enrolledVersion', {
        enrolledVersion: enrollment.contentVersion,
      })
      .andWhere('revision.contentVersion <= :latestVersion', {
        latestVersion: course.contentVersion,
      })
      .getExists();
  }

  private async createSnapshot(
    manager: EntityManager,
    course: Course,
    userId: string,
    correlationId: string,
  ): Promise<EnrollmentSnapshotData> {
    const enrollments = manager.getRepository(Enrollment);
    const enrollment = await enrollments.save(
      enrollments.create({
        courseId: course.id,
        userId,
        status: 'ACTIVE',
        enrolledAt: new Date(),
        contentVersion: course.contentVersion,
      }),
    );
    const snapshot = enrollmentData(enrollment);
    await this.outbox.created(manager, snapshot, correlationId, course.title);
    return snapshot;
  }

  async listMine(
    user: AuthUser,
    query: PageQuery,
  ): Promise<PageData<EnrolledCourseData>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const [rows, total] = await this.enrollments.findAndCount({
      where: { userId: user.id, status: In(['ACTIVE', 'COMPLETED']) },
      order: { enrolledAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    const courses = rows.length
      ? await this.courses.findBy({ id: In(rows.map((row) => row.courseId)) })
      : [];
    const byId = new Map(courses.map((course) => [course.id, course]));
    return {
      items: rows.flatMap((enrollment) => {
        const course = byId.get(enrollment.courseId);
        return course
          ? [
              {
                enrollment: enrollmentData(enrollment),
                course: courseData(course),
              },
            ]
          : [];
      }),
      page,
      limit,
      total,
    };
  }

  async cancel(
    id: string,
    user: AuthUser,
    correlationId: string = randomUUID(),
  ): Promise<void> {
    await this.enrollments.manager.transaction(async (manager) => {
      const enrollments = manager.getRepository(Enrollment);
      const enrollment = await enrollments.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!enrollment) throw new NotFoundException('Enrollment not found');
      if (enrollment.userId !== user.id)
        throw new ForbiddenException('Enrollment ownership required');
      if (enrollment.status === 'COMPLETED')
        throw new ConflictException({
          code: 'INVALID_ENROLLMENT_TRANSITION',
          message: 'Completed enrollment cannot be cancelled',
          details: {},
        });
      if (enrollment.status === 'ACTIVE') {
        await enrollments.update(
          { id, userId: user.id },
          { status: 'CANCELLED' },
        );
        await this.outbox.cancelled(
          manager,
          {
            enrollmentId: enrollment.id,
            courseId: enrollment.courseId,
            userId: enrollment.userId,
            cancelledAt: new Date().toISOString(),
          },
          correlationId,
        );
      }
    });
  }

  async check(userId: string, courseId: string): Promise<EnrollmentCheckData> {
    const enrollment = await this.enrollments.findOneBy({
      userId,
      courseId,
      status: In(['ACTIVE', 'COMPLETED']),
    });
    return enrollment
      ? {
          enrolled: true,
          enrollmentId: enrollment.id,
          status: enrollment.status,
        }
      : { enrolled: false };
  }

  private requireLearner(user: AuthUser): void {
    if (!canLearn(user))
      throw new ForbiddenException('Active learner account required');
  }
}

export function enrollmentData(enrollment: Enrollment): EnrollmentSnapshotData {
  return {
    enrollmentId: enrollment.id,
    courseId: enrollment.courseId,
    userId: enrollment.userId,
    status: enrollment.status,
    enrolledAt: enrollment.enrolledAt.toISOString(),
    contentVersion: enrollment.contentVersion,
  };
}
