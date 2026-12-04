import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  AuthUser,
  CreateDiscussionRequest,
  DiscussionData,
  DiscussionQuery,
  PinDiscussionRequest,
  UpdateDiscussionRequest,
  VersionRequest,
} from '@lms/contracts';
import { DataSource, In } from 'typeorm';
import type { EntityManager } from 'typeorm';
import { Course } from '../courses/entities/course.entity';
import { Enrollment } from '../enrollments/entities/enrollment.entity';
import { Lesson } from '../lessons/entities/lesson.entity';
import { Discussion } from './discussion.entity';
import { persistNotificationRequested } from '../notifications/persist-notification-requested';
import { CourseRevision } from '../course-revisions/entities/course-revision.entity';
import { canLearn } from '@lms/auth';

@Injectable()
export class DiscussionsService {
  constructor(private readonly db: DataSource) {}

  private async access(
    manager: EntityManager,
    courseId: string,
    user: AuthUser,
    view?: 'LEARNING' | 'MANAGEMENT',
  ) {
    if (user.status !== 'ACTIVE')
      throw new ForbiddenException('Active account required');
    const course = await manager.findOneBy(Course, { id: courseId });
    if (!course) throw new NotFoundException('Course not found');
    const owner =
      user.role === 'ADMIN' ||
      (user.role === 'INSTRUCTOR' && course.instructorId === user.id);
    if (view === 'MANAGEMENT') {
      if (!owner) throw new ForbiddenException('Course management required');
      return {
        owner,
        learner: false,
        contentVersion: course.contentVersion,
        course,
      };
    }
    const enrollment = canLearn(user)
      ? await manager.findOneBy(Enrollment, {
          courseId,
          userId: user.id,
          status: In(['ACTIVE', 'COMPLETED']),
        })
      : null;
    const learner =
      Boolean(enrollment) &&
      course.instructorId.toLowerCase() !== user.id.toLowerCase() &&
      course.status === 'PUBLISHED' &&
      course.moderationStatus !== 'SUSPENDED';
    if (learner && enrollment)
      return {
        owner,
        learner: true,
        contentVersion: enrollment.contentVersion,
        course,
      };
    if (view === 'LEARNING' || !owner)
      throw new ForbiddenException(
        'Valid enrollment in another published course required',
      );
    return {
      owner,
      learner: false,
      contentVersion: course.contentVersion,
      course,
    };
  }

  async list(courseId: string, query: DiscussionQuery, user: AuthUser) {
    const access = await this.access(
      this.db.manager,
      courseId,
      user,
      query.view,
    );
    if (query.lessonId) {
      const lesson = await this.db.manager.findOneBy(Lesson, {
        id: query.lessonId,
        courseId,
      });
      if (!lesson)
        throw new UnprocessableEntityException({
          code: 'INVALID_LESSON_RELATION',
          message: 'Lesson must belong to this course',
        });
      if (access.learner && lesson.revisionId) {
        const revision = await this.db.manager.findOneBy(CourseRevision, {
          id: lesson.revisionId,
          courseId,
          status: 'PUBLISHED',
          contentVersion: access.contentVersion,
        });
        if (!revision)
          throw new ForbiddenException(
            'Lesson is outside enrolled content version',
          );
      } else if (
        access.learner &&
        access.contentVersion !== access.course.initialPublishedContentVersion
      ) {
        throw new ForbiddenException(
          'Lesson is outside enrolled content version',
        );
      }
    }
    const page = query.page ?? 1,
      limit = query.limit ?? 20;
    const [rows, total] = await this.db.manager.findAndCount(Discussion, {
      where: {
        courseId,
        ...(query.lessonId ? { lessonId: query.lessonId } : {}),
      },
      order: { createdAt: 'DESC', id: 'ASC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { items: rows.map(discussionData), page, limit, total };
  }

  async create(
    courseId: string,
    input: CreateDiscussionRequest,
    user: AuthUser,
  ) {
    return this.db.transaction(async (manager) => {
      const access = await this.access(manager, courseId, user, input.view);
      const lessonId = input.lessonId ?? null;
      if (lessonId) {
        const lesson = await manager.findOneBy(Lesson, {
          id: lessonId,
          courseId,
        });
        if (!lesson)
          throw new UnprocessableEntityException({
            code: 'INVALID_LESSON_RELATION',
            message: 'Lesson must belong to this course',
          });
        // A learner can discuss only a lesson in their pinned published snapshot.
        if (access.learner && lesson.revisionId) {
          const revision = await manager.findOneBy(CourseRevision, {
            id: lesson.revisionId,
            courseId,
            status: 'PUBLISHED',
            contentVersion: access.contentVersion,
          });
          if (!revision)
            throw new ForbiddenException(
              'Lesson is outside enrolled content version',
            );
        } else if (access.learner) {
          const course = await manager.findOneByOrFail(Course, {
            id: courseId,
          });
          if (access.contentVersion !== course.initialPublishedContentVersion)
            throw new ForbiddenException(
              'Lesson is outside enrolled content version',
            );
        }
      }
      let recipientId = access.course.instructorId;
      if (input.parentId) {
        const parent = await manager.findOne(Discussion, {
          where: { id: input.parentId },
          lock: { mode: 'pessimistic_write' },
        });
        if (
          !parent ||
          parent.courseId !== courseId ||
          parent.lessonId !== lessonId ||
          parent.parentId !== null
        )
          throw new UnprocessableEntityException({
            code: 'INVALID_LESSON_RELATION',
            message:
              'Parent must be a root discussion in the same course and lesson',
          });
        recipientId = parent.authorId;
      }
      const saved = await manager.save(
        Discussion,
        manager.create(Discussion, {
          courseId,
          lessonId,
          parentId: input.parentId ?? null,
          authorId: user.id,
          body: cleanBody(input.body),
          pinned: false,
          version: 1,
        }),
      );
      if (recipientId !== user.id) {
        await persistNotificationRequested(manager, {
          recipient: { kind: 'USER', userId: recipientId },
          type: input.parentId ? 'DISCUSSION_REPLIED' : 'DISCUSSION_CREATED',
          courseId,
          revisionId: null,
          resourceId: saved.id,
          title: input.parentId
            ? 'New discussion reply'
            : 'New course discussion',
          message: access.course.title,
        });
      }
      return discussionData(saved);
    });
  }

  async mutate(
    id: string,
    input: UpdateDiscussionRequest | PinDiscussionRequest | VersionRequest,
    user: AuthUser,
    operation: 'update' | 'pin' | 'delete',
  ) {
    return this.db.transaction(async (manager) => {
      const row = await manager.findOne(Discussion, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!row) throw new NotFoundException('Discussion not found');
      const { owner } = await this.access(manager, row.courseId, user);
      if (
        operation === 'pin'
          ? !owner
          : operation === 'update'
            ? row.authorId !== user.id && user.role !== 'ADMIN'
            : row.authorId !== user.id && !owner
      )
        throw new ForbiddenException('Discussion permission required');
      if (row.version !== input.expectedVersion)
        throw new ConflictException({
          code: 'VERSION_CONFLICT',
          message: 'Discussion was changed',
          details: {
            expectedVersion: input.expectedVersion,
            currentVersion: row.version,
          },
        });
      if (operation === 'delete') {
        await manager.delete(Discussion, { parentId: id });
        await manager.delete(Discussion, { id });
        return;
      }
      if (operation === 'pin')
        row.pinned = (input as PinDiscussionRequest).pinned;
      else row.body = cleanBody((input as UpdateDiscussionRequest).body);
      row.version += 1;
      return discussionData(await manager.save(Discussion, row));
    });
  }
}

// Store plain text; clients must render as text rather than interpret markup.
function cleanBody(body: string): string {
  return body.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
export function discussionData(row: Discussion): DiscussionData {
  return {
    id: row.id,
    courseId: row.courseId,
    lessonId: row.lessonId,
    parentId: row.parentId,
    authorId: row.authorId,
    body: row.body,
    pinned: row.pinned,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
