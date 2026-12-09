import { parseContract } from '@lms/contracts';
import { persistNotificationRequested } from './persist-notification-requested';
import { getMockUser } from '@lms/auth';
import { CourseRevisionsService } from '../course-revisions/course-revisions.service';
import { DiscussionsService } from '../discussions/discussions.service';
import { Course } from '../courses/entities/course.entity';
import { Chapter } from '../chapters/entities/chapter.entity';
import { Discussion } from '../discussions/discussion.entity';
import { EnrollmentOutboxEvent } from '../outbox/enrollment-outbox.entity';

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const instructor = getMockUser('instructorA');
const student = getMockUser('studentA');

describe('Additional transactional notification producers', () => {
  let manager: any;
  let course: any;
  let revision: any;
  let db: any;
  beforeEach(() => {
    course = {
      id,
      instructorId: instructor.id,
      title: 'Course',
      status: 'DRAFT',
      version: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    revision = {
      id,
      courseId: id,
      status: 'DRAFT',
      version: 1,
      createdAt: new Date(),
      completionPolicy: { courseId: id, contentVersion: 1 },
    };
    manager = {
      find: jest.fn(async (entity) =>
        entity === Chapter
          ? [{ id, title: 'Chapter', endSectionQuiz: { quizId: id } }]
          : [{ chapterId: id }],
      ),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      findOneBy: jest.fn(async (entity) =>
        entity === Course ? course : { contentVersion: 1 },
      ),
      findOne: jest.fn().mockResolvedValue({
        id,
        courseId: id,
        lessonId: null,
        parentId: null,
        authorId: student.id,
      }),
      create: jest.fn((_entity, row) => row),
      save: jest.fn(async (_entity, row) => ({
        id,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...row,
      })),
    };
    db = { transaction: jest.fn(async (work) => work(manager)) };
  });
  it.each(['', 'x'.repeat(11000)])(
    'bounds text and produces a schema-valid event',
    async (message) => {
      await persistNotificationRequested(manager, {
        recipient: { kind: 'ADMINS' },
        type: 'COURSE_SUBMITTED',
        courseId: id,
        revisionId: null,
        resourceId: id,
        title: 'x'.repeat(201),
        message,
      });
      const row = event();
      expect(row.event.payload.title).toHaveLength(200);
      expect(row.event.payload.message.length).toBeGreaterThan(0);
      expect(row.event.payload.message.length).toBeLessThanOrEqual(10000);
      parseContract('NotificationRequestedEvent', row.event);
    },
  );
  function submissions() {
    return new CourseRevisionsService(
      {
        findOneBy: async () => course,
        findOneByOrFail: async () => course,
      } as never,
      {} as never,
      {
        findOneBy: async () => revision,
        findOneByOrFail: async () => revision,
      } as never,
      {} as never,
      {} as never,
      {} as never,
      db,
    );
  }
  function event() {
    const call = manager.save.mock.calls.find(
      ([entity]: any[]) => entity === EnrollmentOutboxEvent,
    );
    return call?.[1];
  }
  it.each(['course', 'revision'])(
    'writes %s submission and admin notification through one manager',
    async (kind) => {
      const service = submissions();
      if (kind === 'course')
        await service.submit(id, { expectedVersion: 1 }, instructor);
      else await service.submitRevision(id, { expectedVersion: 1 }, instructor);
      expect(manager.update).toHaveBeenCalledTimes(1);
      expect(event()).toMatchObject({
        routingKey: 'notification.requested.v1',
        event: {
          eventType: 'notification.requested',
          producer: 'course-service',
          version: 1,
          payload: {
            recipient: { kind: 'ADMINS' },
            type: kind === 'course' ? 'COURSE_SUBMITTED' : 'REVISION_SUBMITTED',
            courseId: id,
            revisionId: kind === 'course' ? null : id,
          },
        },
      });
    },
  );
  it.each(['course', 'revision'])(
    'does not notify a lost %s submission race',
    async (kind) => {
      manager.update.mockResolvedValue({ affected: 0 });
      const service = submissions();
      await expect(
        kind === 'course'
          ? service.submit(id, { expectedVersion: 1 }, instructor)
          : service.submitRevision(id, { expectedVersion: 1 }, instructor),
      ).rejects.toThrow();
      expect(event()).toBeUndefined();
    },
  );
  it.each([false, true])(
    'targets the instructor or original root author (reply=%s)',
    async (reply) => {
      course.status = 'PUBLISHED';
      await new DiscussionsService(db).create(
        id,
        { body: 'Question', ...(reply ? { parentId: id } : {}) },
        reply ? instructor : student,
      );
      expect(event().event.payload).toMatchObject({
        type: reply ? 'DISCUSSION_REPLIED' : 'DISCUSSION_CREATED',
        recipient: { kind: 'USER', userId: reply ? student.id : instructor.id },
        resourceId: id,
      });
      expect(manager.save.mock.calls[0][0]).toBe(Discussion);
    },
  );
  it.each([false, true])(
    'skips actor self notifications (reply=%s)',
    async (reply) => {
      course.status = 'PUBLISHED';
      await new DiscussionsService(db).create(
        id,
        { body: 'Question', ...(reply ? { parentId: id } : {}) },
        reply ? student : instructor,
      );
      expect(event()).toBeUndefined();
    },
  );
  it('does not notify an invalid reply or unauthorized participant', async () => {
    manager.findOne.mockResolvedValue(null);
    await expect(
      new DiscussionsService(db).create(
        id,
        { body: 'Reply', parentId: id },
        student,
      ),
    ).rejects.toThrow();
    await expect(
      new DiscussionsService(db).create(
        id,
        { body: 'Question' },
        { ...student, status: 'INACTIVE' },
      ),
    ).rejects.toThrow();
    expect(manager.save).not.toHaveBeenCalled();
  });
  it('propagates outbox failure to roll back a successful mutation', async () => {
    manager.save.mockRejectedValue(new Error('outbox failed'));
    await expect(
      submissions().submit(id, { expectedVersion: 1 }, instructor),
    ).rejects.toThrow('outbox failed');
  });
});
