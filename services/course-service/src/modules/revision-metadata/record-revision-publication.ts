import { ConflictException } from '@nestjs/common';
import { IsNull } from 'typeorm';
import type { EntityManager } from 'typeorm';
import type { RequiredAssessment } from '@lms/contracts';
import { CourseRevision } from '../course-revisions/entities/course-revision.entity';
import { Chapter } from '../chapters/entities/chapter.entity';
import { Lesson } from '../lessons/entities/lesson.entity';
import { LearningItem } from '../learning-items/entities/learning-item.entity';
import { CoursePatchNotice, CourseRevisionChange } from './entities';
import { CourseMigrationDispatch } from '../outbox/course-migration-dispatch';
import { CompletionPolicy } from '../completion-policy/entities/completion-policy.entity';

const entityLabels = {
  CHAPTER: 'chương',
  LESSON: 'bài học',
  LEARNING_ITEM: 'mục học',
} as const;

const fieldLabels: Record<string, string> = {
  title: 'tên',
  order: 'thứ tự',
  endSectionQuiz: 'quiz cuối chương',
  chapterId: 'chương chứa bài',
  type: 'loại nội dung',
  videoUrl: 'video',
  durationSeconds: 'thời lượng video',
  body: 'nội dung',
  bodyFormat: 'định dạng nội dung',
  attachments: 'tệp đính kèm',
  quizId: 'quiz liên kết',
  assessmentVersion: 'phiên bản quiz',
  required: 'trạng thái bắt buộc',
  lessonId: 'bài chứa mục học',
};

function assessmentKeys(assessments: RequiredAssessment[]) {
  return assessments
    .map(({ quizId, assessmentVersion, passingScorePercent }) =>
      JSON.stringify([quizId, assessmentVersion, passingScorePercent]),
    )
    .sort()
    .join('\n');
}

function describeAssessments(
  assessments: RequiredAssessment[],
  titles: Map<string, string>,
): string {
  return (
    assessments
      .map(
        ({ quizId, assessmentVersion, passingScorePercent }) =>
          `${titles.get(quizId) ?? 'Quiz'} (v${assessmentVersion}, đạt từ ${passingScorePercent}%)`,
      )
      .join('; ') || 'không có'
  );
}

export async function compareRevision(
  manager: EntityManager,
  revision: CourseRevision,
) {
  const base = await manager.findOneBy(CourseRevision, {
    courseId: revision.courseId,
    contentVersion: revision.baseContentVersion,
    status: 'PUBLISHED',
  });
  const baseWhere = {
    courseId: revision.courseId,
    revisionId: base?.id ?? IsNull(),
  };
  const targetWhere = { courseId: revision.courseId, revisionId: revision.id };
  const policyChanges: string[] = [];
  const changes: CourseRevisionChange[] = [];
  const oldChapterQuizzes = new Map<string, RequiredAssessment>();
  const oldChapterTitles = new Map<string, string>();
  const chapterTitles = new Map<string, string>();
  const oldLessonLocations = new Map<string, string>();
  const lessonLocations = new Map<string, string>();
  const quizTitles = new Map<string, string>();
  // Compare fields explicitly: clone IDs, timestamps and entity versions are not content changes.
  const groups = [
    {
      entity: Chapter,
      type: 'CHAPTER' as const,
      sources: revision.sourceChapterIds,
      fields: ['title', 'order', 'endSectionQuiz'],
    },
    {
      entity: Lesson,
      type: 'LESSON' as const,
      sources: revision.sourceLessonIds,
      fields: ['title', 'order', 'chapterId'],
    },
    {
      entity: LearningItem,
      type: 'LEARNING_ITEM' as const,
      sources: revision.sourceItemIds,
      fields: [
        'title',
        'type',
        'videoUrl',
        'durationSeconds',
        'body',
        'bodyFormat',
        'attachments',
        'quizId',
        'assessmentVersion',
        'required',
        'order',
        'lessonId',
      ],
    },
  ];
  const affectedItemIds: string[] = [];
  for (const group of groups) {
    if (!group.sources)
      throw new ConflictException('Revision source mapping unavailable');
    const before = await manager.find<Chapter | Lesson | LearningItem>(
      group.entity,
      { where: baseWhere },
    );
    const after = await manager.find<Chapter | Lesson | LearningItem>(
      group.entity,
      { where: targetWhere },
    );
    if (group.type === 'CHAPTER') {
      for (const chapter of before)
        oldChapterTitles.set(chapter.id, chapter.title);
      for (const chapter of after) chapterTitles.set(chapter.id, chapter.title);
      for (const chapter of before)
        if ('endSectionQuiz' in chapter && chapter.endSectionQuiz)
          oldChapterQuizzes.set(chapter.id, chapter.endSectionQuiz);
      for (const chapter of [...before, ...after]) {
        if (!('endSectionQuiz' in chapter) || !chapter.endSectionQuiz) continue;
        quizTitles.set(
          chapter.endSectionQuiz.quizId,
          `Quiz cuối chương “${chapter.title}”`,
        );
      }
    }
    if (group.type === 'LESSON') {
      for (const lesson of before) {
        if ('chapterId' in lesson)
          oldLessonLocations.set(
            lesson.id,
            [oldChapterTitles.get(lesson.chapterId), lesson.title]
              .filter(Boolean)
              .join(' › '),
          );
      }
      for (const lesson of after) {
        if ('chapterId' in lesson)
          lessonLocations.set(
            lesson.id,
            [chapterTitles.get(lesson.chapterId), lesson.title]
              .filter(Boolean)
              .join(' › '),
          );
      }
    }
    if (group.type === 'LEARNING_ITEM') {
      for (const item of [...before, ...after])
        if ('quizId' in item && item.quizId)
          quizTitles.set(item.quizId, `“${item.title}”`);
    }
    const label = entityLabels[group.type];
    const oldById = new Map(before.map((item) => [item.id, item]));
    const consumed = new Set<string>();
    for (const item of after) {
      const sourceId = group.sources[item.id];
      const source = sourceId ? oldById.get(sourceId) : undefined;
      if (sourceId && !source)
        throw new ConflictException('Revision source snapshot unavailable');
      if (source) consumed.add(source.id);
      const normalize = (row: object, target: boolean) =>
        Object.fromEntries(
          group.fields.map((field) => {
            let value = (row as Record<string, unknown>)[field];
            if (target && typeof value === 'string') {
              const targetId = value;
              if (field === 'chapterId')
                value = revision.sourceChapterIds[targetId] ?? targetId;
              if (field === 'lessonId')
                value = revision.sourceLessonIds[targetId] ?? targetId;
            }
            return [field, value];
          }),
        );
      let location = revisionLocation(item, chapterTitles, lessonLocations);
      let summary: string;
      if (source) {
        const previous = normalize(source, false);
        const current = normalize(item, true);
        const fields = group.fields.filter(
          (field) =>
            JSON.stringify(previous[field]) !== JSON.stringify(current[field]),
        );
        if (!fields.length) continue;
        if (fields.includes('chapterId') || fields.includes('lessonId')) {
          const previousLocation = revisionLocation(
            source,
            oldChapterTitles,
            oldLessonLocations,
          );
          if (previousLocation && location && previousLocation !== location)
            location = `${previousLocation} → ${location}`;
        }
        const title =
          source.title === item.title
            ? `“${item.title}”`
            : `“${source.title}” → “${item.title}”`;
        summary = `Cập nhật ${label} ${title} (${fields.map((field) => fieldLabels[field]).join(', ')}).`;
      } else {
        summary = `Thêm ${label} “${item.title}”.`;
      }
      changes.push(
        manager.create(CourseRevisionChange, {
          revisionId: revision.id,
          entityType: group.type,
          entityId: item.id,
          changeType: source ? 'UPDATED' : 'ADDED',
          oldVersion: source?.version ?? null,
          newVersion: item.version,
          isCritical: revision.updateType === 'CRITICAL',
          summary: location ? `${location} · ${summary}` : summary,
        }),
      );
    }
    for (const source of before.filter((row) => !consumed.has(row.id))) {
      const location = revisionLocation(
        source,
        oldChapterTitles,
        oldLessonLocations,
      );
      const summary = `Xóa ${label} “${source.title}”.`;
      changes.push(
        manager.create(CourseRevisionChange, {
          revisionId: revision.id,
          entityType: group.type,
          entityId: source.id,
          changeType: 'DELETED',
          oldVersion: source.version,
          newVersion: null,
          isCritical: revision.updateType === 'CRITICAL',
          summary: location ? `${location} · ${summary}` : summary,
        }),
      );
    }
  }
  const [basePolicy, targetPolicy] = await Promise.all([
    manager.findOneBy(CompletionPolicy, {
      courseId: revision.courseId,
      contentVersion: revision.baseContentVersion,
    }),
    revision.status === 'PUBLISHED' && revision.contentVersion !== null
      ? manager.findOneBy(CompletionPolicy, {
          courseId: revision.courseId,
          contentVersion: revision.contentVersion,
        })
      : revision.completionPolicy,
  ]);
  if (targetPolicy) {
    if (
      targetPolicy.certificateEnabled !==
      (basePolicy?.certificateEnabled ?? false)
    )
      policyChanges.push(
        targetPolicy.certificateEnabled
          ? 'Bật cấp chứng chỉ khi hoàn thành khóa học.'
          : 'Tắt cấp chứng chỉ cho phiên bản này.',
      );
    if (targetPolicy.sequence !== (basePolicy?.sequence ?? 'FREE'))
      policyChanges.push(
        targetPolicy.sequence === 'SEQUENTIAL'
          ? 'Đổi thứ tự học sang học tuần tự.'
          : 'Đổi thứ tự học sang học tự do.',
      );
    const oldAssessments = basePolicy?.requiredAssessments ?? [];
    if (
      assessmentKeys(oldAssessments) !==
      assessmentKeys(targetPolicy.requiredAssessments)
    )
      policyChanges.push(
        `Quiz bắt buộc của khóa: ${describeAssessments(oldAssessments, quizTitles)} → ${describeAssessments(targetPolicy.requiredAssessments, quizTitles)}.`,
      );
    const oldChapterPolicies = new Map(
      basePolicy?.chapterPolicies.map(({ chapterId, requiredAssessments }) => [
        chapterId,
        requiredAssessments,
      ]),
    );
    for (const chapter of targetPolicy.chapterPolicies) {
      if (!chapterTitles.has(chapter.chapterId)) continue;
      const previousId = revision.sourceChapterIds[chapter.chapterId];
      if (!previousId) continue;
      const defaultQuiz = oldChapterQuizzes.get(previousId);
      const previous = basePolicy
        ? (oldChapterPolicies.get(previousId) ?? [])
        : defaultQuiz
          ? [defaultQuiz]
          : [];
      if (
        assessmentKeys(previous) !== assessmentKeys(chapter.requiredAssessments)
      )
        policyChanges.push(
          `Quiz bắt buộc của chương “${chapterTitles.get(chapter.chapterId)}”: ${describeAssessments(previous, quizTitles)} → ${describeAssessments(chapter.requiredAssessments, quizTitles)}.`,
        );
    }
  }
  return { changes, policyChanges };
}

function revisionLocation(
  item: Chapter | Lesson | LearningItem,
  chapters: Map<string, string>,
  lessons: Map<string, string>,
) {
  if ('lessonId' in item) return lessons.get(item.lessonId);
  if ('chapterId' in item) return chapters.get(item.chapterId);
}

/** Call inside the approval transaction, after saving published item versions. */
export async function recordRevisionPublication(
  manager: EntityManager,
  revision: CourseRevision,
): Promise<void> {
  if (
    revision.status !== 'PUBLISHED' ||
    !revision.publishedAt ||
    revision.contentVersion === null
  )
    throw new ConflictException(
      'Publication metadata requires a published revision',
    );
  const { changes, policyChanges } = await compareRevision(manager, revision);
  if (changes.length) await manager.save(CourseRevisionChange, changes);
  const affectedItemIds = changes
    .filter(
      ({ entityType, changeType }) =>
        entityType === 'LEARNING_ITEM' && changeType !== 'DELETED',
    )
    .map(({ entityId }) => entityId);
  const note = [...changes.map(({ summary }) => summary), ...policyChanges];
  if (
    revision.updateType === 'CRITICAL' &&
    revision.migrationPolicy === 'MIGRATE_AFFECTED_ITEMS' &&
    affectedItemIds.length
  ) {
    await manager.insert(CourseMigrationDispatch, {
      revisionId: revision.id,
      courseId: revision.courseId,
      request: {
        revisionId: revision.id,
        itemIds: affectedItemIds,
        policy: 'REQUIRE_RECOMPLETION',
        reason: 'Critical published course correction',
      },
      sentAt: null,
    });
  }
  await manager.save(
    CoursePatchNotice,
    manager.create(CoursePatchNotice, {
      courseId: revision.courseId,
      revisionId: revision.id,
      severity: revision.updateType === 'CRITICAL' ? 'CRITICAL' : 'INFO',
      title: `Cập nhật khóa học v${revision.contentVersion}`,
      message: note.length
        ? note.map((change) => `• ${change}`).join('\n')
        : 'Phiên bản này giữ nguyên nội dung và điều kiện hoàn thành.',
      requiresAction: revision.migrationPolicy === 'MIGRATE_AFFECTED_ITEMS',
      publishedAt: revision.publishedAt,
    }),
  );
}
