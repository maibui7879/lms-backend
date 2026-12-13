import type { EntityManager } from 'typeorm';
import {
  compareRevision,
  recordRevisionPublication,
} from './record-revision-publication';
import { CourseRevision } from '../course-revisions/entities/course-revision.entity';
import { LearningItem } from '../learning-items/entities/learning-item.entity';
import { CoursePatchNotice, CourseRevisionChange } from './entities';
import { CourseMigrationDispatch } from '../outbox/course-migration-dispatch';
import { CompletionPolicy } from '../completion-policy/entities/completion-policy.entity';
import { Lesson } from '../lessons/entities/lesson.entity';

it('records only changed content, additions and deletions, and one critical notice', async () => {
  const revision = Object.assign(new CourseRevision(), {
    id: 'revision',
    courseId: 'course',
    status: 'PUBLISHED',
    contentVersion: 2,
    baseContentVersion: 1,
    publishedAt: new Date(),
    updateType: 'CRITICAL',
    migrationPolicy: 'MIGRATE_AFFECTED_ITEMS',
    sourceChapterIds: {},
    sourceLessonIds: { clonedLesson: 'lesson' },
    sourceItemIds: { unchanged: 'original', changed: 'oldChanged' },
  });
  const saves: { entity: unknown; value: unknown }[] = [];
  const before = [
    { id: 'original', title: 'Same', lessonId: 'lesson', version: 1 },
    { id: 'oldChanged', title: 'Before', lessonId: 'lesson', version: 1 },
    { id: 'deleted', title: 'Removed', version: 1 },
  ];
  const after = [
    { id: 'unchanged', title: 'Same', lessonId: 'clonedLesson', version: 1 },
    { id: 'changed', title: 'After', lessonId: 'clonedLesson', version: 2 },
    { id: 'added', title: 'New', version: 1 },
  ];
  const manager = {
    insert: jest.fn().mockResolvedValue({}),
    findOneBy: jest.fn(
      async (entity: unknown, where: { contentVersion: number }) =>
        entity === CompletionPolicy && where.contentVersion === 2
          ? {
              certificateEnabled: true,
              sequence: 'SEQUENTIAL',
              requiredAssessments: [
                {
                  quizId: 'quiz',
                  assessmentVersion: 1,
                  passingScorePercent: 50,
                },
              ],
              chapterPolicies: [],
            }
          : null,
    ),
    find: jest.fn(
      async (entity: unknown, options: { where: { revisionId: unknown } }) =>
        entity === LearningItem
          ? options.where.revisionId === revision.id
            ? after
            : before
          : entity === Lesson
            ? [
                {
                  id:
                    options.where.revisionId === revision.id
                      ? 'clonedLesson'
                      : 'lesson',
                  chapterId: 'chapter',
                  title: 'Bài học mẫu',
                  version: 1,
                },
              ]
            : [],
    ),
    create: (_entity: unknown, value: unknown) => value,
    save: async (entity: unknown, value: unknown) => {
      saves.push({ entity, value });
      return value;
    },
  };
  const preview = await compareRevision(manager as unknown as EntityManager, {
    ...revision,
    status: 'IN_REVIEW',
    contentVersion: null,
    completionPolicy: {
      courseId: revision.courseId,
      contentVersion: revision.baseContentVersion,
      requiredItemIds: [],
      requiredAssessments: [],
      chapterPolicies: [],
      sequence: 'SEQUENTIAL',
      assessmentRule: 'ANY_PASSED_ATTEMPT_SAME_VERSION',
      certificateEnabled: true,
    },
  });
  expect(preview.changes[0]).toMatchObject({
    entityId: 'changed',
    summary: 'Bài học mẫu · Cập nhật mục học “Before” → “After” (tên).',
  });
  expect(preview.policyChanges).toContain(
    'Bật cấp chứng chỉ khi hoàn thành khóa học.',
  );
  expect(saves).toEqual([]);
  expect(manager.insert).not.toHaveBeenCalled();
  await recordRevisionPublication(
    manager as unknown as EntityManager,
    revision,
  );
  const changes = saves.find((save) => save.entity === CourseRevisionChange)
    ?.value as CourseRevisionChange[];
  expect(manager.insert).toHaveBeenCalledWith(CourseMigrationDispatch, {
    revisionId: 'revision',
    courseId: 'course',
    sentAt: null,
    request: {
      revisionId: 'revision',
      itemIds: ['changed', 'added'],
      policy: 'REQUIRE_RECOMPLETION',
      reason: 'Critical published course correction',
    },
  });
  expect(changes.map((change) => [change.entityId, change.changeType])).toEqual(
    [
      ['changed', 'UPDATED'],
      ['added', 'ADDED'],
      ['deleted', 'DELETED'],
    ],
  );
  expect(
    saves.find((save) => save.entity === CoursePatchNotice)?.value,
  ).toMatchObject({
    severity: 'CRITICAL',
    requiresAction: true,
    revisionId: 'revision',
    title: 'Cập nhật khóa học v2',
    message: [
      '• Bài học mẫu · Cập nhật mục học “Before” → “After” (tên).',
      '• Thêm mục học “New”.',
      '• Xóa mục học “Removed”.',
      '• Bật cấp chứng chỉ khi hoàn thành khóa học.',
      '• Đổi thứ tự học sang học tuần tự.',
      '• Quiz bắt buộc của khóa: không có → Quiz (v1, đạt từ 50%).',
    ].join('\n'),
  });
});
