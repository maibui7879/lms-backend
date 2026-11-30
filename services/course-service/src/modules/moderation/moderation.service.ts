import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type {
  AuthUser,
  CourseRatingReviewData,
  CourseModerationAuditData,
} from '@lms/contracts';
import { DataSource, In, QueryFailedError } from 'typeorm';
import { Course } from '../courses/entities/course.entity';
import { courseData } from '../courses/courses.service';
import { Enrollment } from '../enrollments/entities/enrollment.entity';
import { persistNotificationRequested } from '../notifications/persist-notification-requested';
import { CourseModerationAudit, LearnerCourseReview } from './entities';
import { object, pagination, reviewInput, text } from './validation';

export function learnerReviewData(
  review: LearnerCourseReview,
): CourseRatingReviewData {
  return {
    id: review.id,
    courseId: review.courseId,
    userId: review.userId,
    rating: review.rating,
    comment: review.comment,
    createdAt: review.createdAt.toISOString(),
    updatedAt: review.updatedAt.toISOString(),
  };
}
export function moderationAuditData(
  audit: CourseModerationAudit,
): CourseModerationAuditData {
  return {
    id: audit.id,
    targetId: audit.targetId,
    actorId: audit.actorId,
    action: audit.action as CourseModerationAuditData['action'],
    reason: audit.reason,
    previousStatus:
      audit.previousStatus as CourseModerationAuditData['previousStatus'],
    status: audit.status as CourseModerationAuditData['status'],
    createdAt: audit.createdAt.toISOString(),
  };
}

@Injectable()
export class ModerationService {
  constructor(private readonly db: DataSource) {}
  admin(user: AuthUser) {
    if (user.role !== 'ADMIN' || user.status !== 'ACTIVE')
      throw new ForbiddenException('Active admin required');
  }
  async adminCourse(id: string, user: AuthUser) {
    this.admin(user);
    const course = await this.db.getRepository(Course).findOneBy({ id });
    if (!course) throw new NotFoundException('Course not found');
    return {
      ...courseData(course),
      audit: (
        await this.db
          .getRepository(CourseModerationAudit)
          .find({ where: { targetId: id }, order: { createdAt: 'DESC' } })
      ).map(moderationAuditData),
    };
  }
  async moderate(
    id: string,
    suspended: boolean,
    body: unknown,
    user: AuthUser,
  ) {
    this.admin(user);
    const input = object(body, ['reason', 'expectedVersion']);
    const reason = text(input.reason, 2000);
    if (
      !Number.isSafeInteger(input.expectedVersion) ||
      Number(input.expectedVersion) < 1
    )
      throw new BadRequestException(
        'expectedVersion must be a positive integer',
      );
    return this.db.transaction(async (manager) => {
      const course = await manager.findOne(Course, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!course) throw new NotFoundException('Course not found');
      if (course.version !== input.expectedVersion)
        throw new ConflictException({
          code: 'VERSION_CONFLICT',
          message: 'Course was changed by another request',
          details: {
            expectedVersion: input.expectedVersion,
            currentVersion: course.version,
          },
        });
      const status = suspended ? 'SUSPENDED' : 'ACTIVE';
      if ((course.moderationStatus ?? 'ACTIVE') === status)
        throw new ConflictException(
          'Course already has requested moderation status',
        );
      await manager.save(CourseModerationAudit, {
        targetId: id,
        actorId: user.id,
        reason,
        previousStatus: course.moderationStatus ?? 'ACTIVE',
        status,
        action: suspended ? 'COURSE_SUSPENDED' : 'COURSE_UNSUSPENDED',
      });
      course.moderationStatus = status;
      course.version += 1;
      await manager.save(course);
      await persistNotificationRequested(manager, {
        recipient: { kind: 'USER', userId: course.instructorId },
        type: suspended ? 'COURSE_SUSPENDED' : 'COURSE_UNSUSPENDED',
        courseId: id,
        revisionId: null,
        resourceId: id,
        title: suspended ? 'Course suspended' : 'Course unsuspended',
        message: reason,
      });
      return courseData(course);
    });
  }
  async publicCourse(id: string) {
    const course = await this.db
      .getRepository(Course)
      .findOneBy({ id, status: 'PUBLISHED', moderationStatus: 'ACTIVE' });
    if (!course) throw new NotFoundException('Course not found');
    return course;
  }
  async reviews(id: string, query: Record<string, unknown>) {
    await this.publicCourse(id);
    const { page, limit } = pagination(query);
    const [items, total] = await this.db
      .getRepository(LearnerCourseReview)
      .findAndCount({
        where: { courseId: id },
        order: { createdAt: 'DESC', id: 'DESC' },
        skip: (page - 1) * limit,
        take: limit,
      });
    return { items: items.map(learnerReviewData), total, page, limit };
  }
  async writeReview(
    id: string,
    body: unknown,
    user: AuthUser,
    update: boolean,
  ) {
    const input = reviewInput(body);
    if (user.status !== 'ACTIVE')
      throw new ForbiddenException('Active account required');
    try {
      return await this.db.transaction(async (manager) => {
        const course = await manager.findOne(Course, {
          where: { id },
          lock: { mode: 'pessimistic_read' },
        });
        if (!course) throw new NotFoundException('Course not found');
        if (course.status !== 'PUBLISHED')
          throw new ConflictException('Only published courses can be reviewed');
        if (course.instructorId === user.id)
          throw new ForbiddenException('Owners cannot review their course');
        const enrolled = await manager.findOneBy(Enrollment, {
          courseId: id,
          userId: user.id,
          status: In(['ACTIVE', 'COMPLETED']),
        });
        if (!enrolled) throw new ForbiddenException('Enrollment required');
        const repository = manager.getRepository(LearnerCourseReview);
        const existing = await repository.findOneBy({
          courseId: id,
          userId: user.id,
        });
        if (update && !existing)
          throw new NotFoundException('Review not found');
        if (!update && existing)
          throw new ConflictException('Review already exists');
        return learnerReviewData(
          await repository.save(
            existing
              ? Object.assign(existing, {
                  courseId: id,
                  userId: user.id,
                  ...input,
                })
              : repository.create({ courseId: id, userId: user.id, ...input }),
          ),
        );
      });
    } catch (error) {
      if (
        error instanceof QueryFailedError &&
        (error.driverError as { code?: string }).code === '23505'
      )
        throw new ConflictException('Review already exists');
      throw error;
    }
  }
  async deleteReview(id: string, user: AuthUser) {
    if (user.status !== 'ACTIVE')
      throw new ForbiddenException('Active account required');
    const result = await this.db
      .getRepository(LearnerCourseReview)
      .delete({ courseId: id, userId: user.id });
    if (!result.affected) throw new NotFoundException('Review not found');
  }
  async myReview(id: string, user: AuthUser) {
    if (user.status !== 'ACTIVE')
      throw new ForbiddenException('Active account required');
    const review = await this.db
      .getRepository(LearnerCourseReview)
      .findOneBy({ courseId: id, userId: user.id });
    if (!review) throw new NotFoundException('Review not found');
    return learnerReviewData(review);
  }
  async rating(id: string) {
    await this.publicCourse(id);
    const query = this.db
      .getRepository(LearnerCourseReview)
      .createQueryBuilder('review')
      .innerJoin(Course, 'course', 'course.id = review.courseId')
      .where(
        'course.status = :status AND course.moderationStatus = :moderation',
        { status: 'PUBLISHED', moderation: 'ACTIVE' },
      )
      .andWhere('course.id = :id', { id })
      .select('AVG(review.rating)', 'averageRating')
      .addSelect('COUNT(*)', 'reviewCount');
    const row = await query.getRawOne<{
      averageRating: string | null;
      reviewCount: string;
    }>();
    return {
      averageRating:
        row?.averageRating === null || !row ? null : Number(row.averageRating),
      reviewCount: Number(row?.reviewCount ?? 0),
    };
  }
}
