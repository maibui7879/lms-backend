import { randomUUID } from 'node:crypto';
import { parseContract } from '@lms/contracts';
import type {
  CourseLearningStructure,
  EnrollmentSnapshotData,
} from '@lms/contracts';
import { ProgressService } from './progress.service';
import type { CourseClient } from '../../integrations/course.client';
import type { ItemCompletionsRepository } from './repositories/item-completions.repository';
import type { LessonCompletionsRepository } from './repositories/lesson-completions.repository';
import type { CourseItemMigrationsRepository } from './repositories/course-item-migrations.repository';
import type { CourseItemMigration } from './entities/course-item-migration.entity';
import type { ItemCompletion } from './entities/item-completion.entity';
import providers from '../../../test/fixtures/learning-providers.mock.json';

const base = parseContract(
  'CourseLearningStructure',
  providers.course.structure,
);
const initial = parseContract(
  'EnrollmentSnapshotData',
  providers.course.enrollment,
);
const context = {
  userId: initial.userId,
  authorization: 'Bearer test',
  requestId: 'prg-01-eleven-courses',
};

function fixture() {
  const rows = Array.from({ length: 11 }, () => {
    const ids = new Map<string, string>();
    const snapshot = JSON.parse(
      JSON.stringify(base).replace(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
        (id) => {
          if (!ids.has(id)) ids.set(id, randomUUID());
          return ids.get(id)!;
        },
      ),
    ) as CourseLearningStructure;
    const enrollment = {
      ...initial,
      courseId: snapshot.outline.courseId,
      enrollmentId: randomUUID(),
    };
    return { enrollment, snapshot };
  });
  let active = 0,
    peak = 0;
  const structure = jest.fn(
    async (enrollment: EnrollmentSnapshotData, _ctx?: typeof context) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return rows.find((r) => r.enrollment.courseId === enrollment.courseId)!
        .snapshot;
    },
  );
  const course = {
    enrollments: jest.fn(async function* (ctx: typeof context) {
      if (ctx.userId === initial.userId) yield* rows.map((r) => r.enrollment);
    }),
    structure,
    structures: jest.fn(
      async (enrollments: EnrollmentSnapshotData[], ctx: typeof context) =>
        Promise.all(
          enrollments.map((enrollment) => structure(enrollment, ctx)),
        ),
    ),
  };
  const storedAt = new Date('2026-12-01T10:00:00Z');
  const complete = jest.fn(async (_scope, id: string) => ({
    learningItemId: id,
    lessonId: id,
    completedAt: storedAt,
    migrationCount: 0,
    invalidatedAt: null,
    invalidationReason: null,
  }));
  const items = {
    list: jest.fn(async (): Promise<ItemCompletion[]> => []),
    complete,
  };
  const lessons = { find: jest.fn(async () => null), complete };
  const migrations = {
    list: jest.fn(async (): Promise<CourseItemMigration[]> => []),
  };
  const progress = new ProgressService(
    course as unknown as CourseClient,
    items as unknown as ItemCompletionsRepository,
    { list: jest.fn(async () => []) } as never,
    lessons as unknown as LessonCompletionsRepository,
    {} as never,
    migrations as unknown as CourseItemMigrationsRepository,
    {} as never,
  );
  const last = rows[10]!;
  const lesson = last.snapshot.outline.chapters[0]!.lessons[0]!;
  return {
    progress,
    rows,
    last,
    lesson,
    course,
    items,
    lessons,
    migrations,
    complete,
    peak: () => peak,
  };
}

describe('PRG-01 lesson/item lookup across eleven enrolled courses', () => {
  it('reads the same data through a scoped lookup with one snapshot request', async () => {
    const f = fixture();
    const expected = await f.progress.getLessonProgress(f.lesson.id, context);
    f.course.structure.mockClear();
    const actual = await f.progress.getLessonProgress(f.lesson.id, context, {
      courseId: f.last.enrollment.courseId,
      contentVersion: f.last.enrollment.contentVersion,
    });
    expect(actual).toEqual(expected);
    expect(f.course.structure).toHaveBeenCalledTimes(1);
    expect(f.course.structure).toHaveBeenLastCalledWith(
      {
        courseId: f.last.enrollment.courseId,
        contentVersion: f.last.enrollment.contentVersion,
      },
      context,
    );
  });

  it('also accepts courseId alone while deriving the version from enrollment', async () => {
    const f = fixture();
    await f.progress.getLessonProgress(f.lesson.id, context, {
      courseId: f.last.enrollment.courseId,
    });
    expect(f.course.structure).toHaveBeenCalledTimes(1);
    expect(f.course.structure).toHaveBeenCalledWith(f.last.enrollment, context);
  });

  it('rejects an incorrect version hint before reading progress', async () => {
    const f = fixture();
    await expect(
      f.progress.getLessonProgress(f.lesson.id, context, {
        courseId: f.last.enrollment.courseId,
        contentVersion: f.last.enrollment.contentVersion + 1,
      }),
    ).rejects.toMatchObject({ response: { code: 'CONTENT_VERSION_MISMATCH' } });
    expect(f.items.list).not.toHaveBeenCalled();
    expect(f.migrations.list).not.toHaveBeenCalled();
  });

  it('does not expose a hinted snapshot if the current account is not enrolled', async () => {
    const f = fixture();
    await expect(
      f.progress.getLessonProgress(
        f.lesson.id,
        { ...context, userId: randomUUID() },
        {
          courseId: f.last.enrollment.courseId,
          contentVersion: f.last.enrollment.contentVersion,
        },
      ),
    ).rejects.toMatchObject({ response: { code: 'ENROLLMENT_REQUIRED' } });
    expect(f.items.list).not.toHaveBeenCalled();
    expect(f.lessons.find).not.toHaveBeenCalled();
  });

  it('returns NOT_FOUND rather than searching another course when the hint does not contain the lesson', async () => {
    const f = fixture();
    await expect(
      f.progress.getLessonProgress(f.lesson.id, context, {
        courseId: f.rows[0]!.enrollment.courseId,
        contentVersion: initial.contentVersion,
      }),
    ).rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
    expect(f.course.structure).toHaveBeenCalledTimes(1);
  });

  it('uses one snapshot and current scope for a scoped completion', async () => {
    const f = fixture();
    await f.progress.completeItem(
      f.lesson.items[0]!.id,
      { completed: true, contentVersion: initial.contentVersion },
      context,
      {
        courseId: f.last.enrollment.courseId,
      },
    );
    expect(f.course.structure).toHaveBeenCalledTimes(1);
    expect(f.complete.mock.calls[0]![0]).toEqual(f.last.enrollment);
  });

  it('rejects conflicting query/body versions before scheduling snapshot requests', async () => {
    const f = fixture();
    await expect(
      f.progress.completeItem(
        f.lesson.items[0]!.id,
        { completed: true, contentVersion: initial.contentVersion },
        context,
        {
          courseId: f.last.enrollment.courseId,
          contentVersion: initial.contentVersion + 1,
        },
      ),
    ).rejects.toMatchObject({ response: { code: 'CONTENT_VERSION_MISMATCH' } });
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.course.structure).not.toHaveBeenCalled();
  });

  it('reads a lesson in course eleven without reading migration data for ten unrelated courses', async () => {
    const f = fixture();
    const result = await f.progress.getLessonProgress(f.lesson.id, context);
    expect(result.courseId).toBe(f.last.enrollment.courseId);
    expect(result.lessonId).toBe(f.lesson.id);
    expect(result.contentVersion).toBe(initial.contentVersion);
    expect(f.course.structure).toHaveBeenCalledTimes(11);
    expect(f.peak()).toBe(4);
    expect(f.migrations.list).toHaveBeenCalledTimes(1);
    expect(f.migrations.list).toHaveBeenCalledWith(
      f.last.enrollment.courseId,
      undefined,
    );
    expect(f.complete).not.toHaveBeenCalled();
  });

  it('saves the matching item using its current enrollment scope', async () => {
    const f = fixture();
    const item = f.lesson.items.find((i) => i.type !== 'QUIZ')!;
    const result = await f.progress.completeItem(
      item.id,
      { completed: true, contentVersion: initial.contentVersion },
      context,
    );
    expect(result.status).toBe('COMPLETED');
    expect(f.complete.mock.calls[0]![0]).toEqual(f.last.enrollment);
    expect(f.migrations.list).toHaveBeenCalledTimes(1);
    expect(f.peak()).toBe(4);
  });

  it('still rejects a lesson whose required items have not been completed', async () => {
    const f = fixture();
    await expect(
      f.progress.completeLesson(
        f.lesson.id,
        { completed: true, contentVersion: initial.contentVersion },
        context,
      ),
    ).rejects.toMatchObject({
      response: { code: 'COURSE_REQUIREMENTS_NOT_MET' },
    });
    expect(f.complete).not.toHaveBeenCalled();
  });

  it('can complete the matching lesson when all required content is valid', async () => {
    const f = fixture();
    const item = f.lesson.items[0]!;
    f.lesson.items = [item];
    const policy = f.last.snapshot.completionPolicy;
    policy.requiredItemIds = [item.id];
    policy.requiredAssessments = [];
    policy.chapterPolicies[0]!.requiredItemIds = [item.id];
    policy.chapterPolicies[0]!.requiredAssessments = [];
    f.items.list.mockResolvedValue([
      {
        enrollmentId: f.last.enrollment.enrollmentId,
        enrolledAt: new Date(f.last.enrollment.enrolledAt),
        contentVersion: f.last.enrollment.contentVersion,
        learningItemId: item.id,
        completedAt: new Date('2026-12-01T09:00:00Z'),
        status: 'COMPLETED',
        invalidatedAt: null,
        invalidationReason: null,
      },
    ]);
    const result = await f.progress.completeLesson(
      f.lesson.id,
      {
        completed: true,
        contentVersion: f.last.enrollment.contentVersion,
      },
      context,
    );
    expect(result.status).toBe('COMPLETED');
    expect(f.complete.mock.calls[0]![0]).toEqual(f.last.enrollment);
    expect(f.complete.mock.calls[0]![1]).toBe(f.lesson.id);
  });

  it('reloads critical item migrations even when the enrollment version stays fixed', async () => {
    const f = fixture();
    const item = f.lesson.items[0]!;
    const before = await f.progress.getLessonProgress(f.lesson.id, context);
    const title = 'Nội dung đã được cập nhật';
    f.migrations.list.mockResolvedValue([
      {
        revisionId: randomUUID(),
        targetItemId: randomUUID(),
        policy: 'REQUIRE_RECOMPLETION',
        courseId: f.last.enrollment.courseId,
        contentVersion: item.contentVersion + 1,
        generation: 1,
        reason: 'Update published content',
        appliedAt: new Date('2026-12-02T10:00:00Z'),
        context: {
          item: {
            ...item,
            id: randomUUID(),
            contentVersion: item.contentVersion + 1,
            title,
          },
          previousItems: [item],
          requiredAssessment: null,
        },
      },
    ]);
    const after = await f.progress.getLessonProgress(f.lesson.id, context, {
      courseId: f.last.enrollment.courseId,
      contentVersion: f.last.enrollment.contentVersion,
    });
    expect(after.contentVersion).toBe(before.contentVersion);
    expect(after.items[0]!.learningItemId).toBe(item.id);
    expect(before.items[0]!.status).toBe('NOT_STARTED');
    expect(after.items[0]!.status).toBe('OUTDATED');
    expect(after.items[0]!.invalidationReason).toBe('Update published content');
    expect(f.migrations.list).toHaveBeenCalledTimes(2);
  });

  it('rejects a stale item version before writing', async () => {
    const f = fixture();
    await expect(
      f.progress.completeItem(
        f.lesson.items[0]!.id,
        { completed: true, contentVersion: initial.contentVersion + 1 },
        context,
      ),
    ).rejects.toMatchObject({
      response: { code: 'CONTENT_VERSION_MISMATCH' },
    });
    expect(f.complete).not.toHaveBeenCalled();
  });

  it('does not let a learner manually complete a Quiz', async () => {
    const f = fixture();
    const quiz = f.lesson.items.find((i) => i.type === 'QUIZ')!;
    await expect(
      f.progress.completeItem(
        quiz.id,
        { completed: true, contentVersion: initial.contentVersion },
        context,
      ),
    ).rejects.toMatchObject({ response: { code: 'FORBIDDEN' } });
    expect(f.complete).not.toHaveBeenCalled();
  });

  it('denies access to another account and never reads its snapshots', async () => {
    const f = fixture();
    await expect(
      f.progress.getLessonProgress(f.lesson.id, {
        ...context,
        userId: randomUUID(),
      }),
    ).rejects.toMatchObject({ response: { code: 'ENROLLMENT_REQUIRED' } });
    expect(f.course.structure).not.toHaveBeenCalled();
  });

  it('does not reuse a previous enrollment after the learner restarts the course', async () => {
    const f = fixture();
    const item = f.lesson.items[0]!;
    await f.progress.completeItem(
      item.id,
      { completed: true, contentVersion: initial.contentVersion },
      context,
    );
    f.last.enrollment = {
      ...f.last.enrollment,
      enrolledAt: '2026-12-02T10:00:00Z',
    };
    await f.progress.completeItem(
      item.id,
      { completed: true, contentVersion: initial.contentVersion },
      context,
    );
    expect(f.complete.mock.calls[1]![0]).toEqual(f.last.enrollment);
    expect(f.course.enrollments).toHaveBeenCalledTimes(2);
  });

  it('returns NOT_FOUND for an absent lesson without irrelevant migration queries', async () => {
    const f = fixture();
    await expect(
      f.progress.getLessonProgress(randomUUID(), context),
    ).rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
    expect(f.migrations.list).not.toHaveBeenCalled();
  });
});
