import type { EntityManager } from 'typeorm';
import { parseContract } from '@lms/contracts';
import { LearningDatabase } from '../../../database/learning-database';
import { CourseClient } from '../../../integrations/course.client';
import { ProgressService } from '../progress.service';
import { ItemCompletionsRepository } from '../repositories/item-completions.repository';
import { AssessmentAttemptsRepository } from '../../progress-sync/repositories/assessment-attempts.repository';
import { LessonCompletionsRepository } from '../repositories/lesson-completions.repository';
import { LearningResumeRepository } from '../repositories/learning-resume.repository';
import { CourseItemMigrationsRepository } from '../repositories/course-item-migrations.repository';
import providers from '../../../../test/fixtures/learning-providers.mock.json';

describe('PRG-05 dashboard batch contract and bounded work', () => {
  const enrollment = parseContract(
    'EnrollmentSnapshotData',
    providers.course.enrollment,
  );
  const structure = parseContract(
    'CourseLearningStructure',
    providers.course.structure,
  );
  const context = {
    userId: enrollment.userId,
    authorization: 'Bearer fixture',
    requestId: 'unit-dashboard',
  };
  const entry = { enrollment, title: 'Khóa học tiếng Việt' };
  function setup() {
    const empty = {
      list: jest.fn(async () => []),
      find: jest.fn(async () => null),
    };
    const course = {
      structures: jest.fn(async (inputs: (typeof enrollment)[]) =>
        inputs.map((input) => ({
          ...structure,
          outline: { ...structure.outline, courseId: input.courseId },
          completionPolicy: {
            ...structure.completionPolicy,
            courseId: input.courseId,
          },
        })),
      ),
      structure: jest.fn(async (_input: typeof enrollment) => structure),
    };
    const manager = {
      query: jest.fn(async () => [
        {
          as_of: new Date('2026-12-02T00:00:00Z'),
          migrations: [],
          attempts: [],
          items: [],
          lessons: [],
          skills: [],
          checkpoints: [],
        },
      ]),
      connection: { getMetadata: () => ({ columns: [] }) },
    } as unknown as EntityManager;
    const database = {
      run: jest.fn(
        async (read: (db: { manager: EntityManager }) => Promise<unknown>) =>
          read({ manager }),
      ),
    };
    const progress = new ProgressService(
      course as unknown as CourseClient,
      empty as unknown as ItemCompletionsRepository,
      empty as unknown as AssessmentAttemptsRepository,
      empty as unknown as LessonCompletionsRepository,
      empty as unknown as LearningResumeRepository,
      empty as unknown as CourseItemMigrationsRepository,
      database as unknown as LearningDatabase,
    );
    return { progress, course, database };
  }
  it('preserves the single-course result, next step and enrollment version', async () => {
    const { progress, course, database } = setup();
    const expected = await progress.dashboardCourse(
      enrollment,
      entry.title,
      context,
    );
    const actual = await progress.dashboardCoursesBatch([entry], context);
    expect(actual).toEqual([expected]);
    expect(actual[0]!.course.contentVersion).toBe(enrollment.contentVersion);
    expect(course.structure).toHaveBeenLastCalledWith(enrollment, context);
    expect(database.run).toHaveBeenCalledTimes(1);
  });
  it('skips Course and PostgreSQL for an empty dashboard', async () => {
    const { progress, course, database } = setup();
    expect(await progress.dashboardCoursesBatch([], context)).toEqual([]);
    expect(course.structure).not.toHaveBeenCalled();
    expect(database.run).not.toHaveBeenCalled();
  });
  const entries = (length: number) =>
    Array.from({ length }, (_, i) => ({
      ...entry,
      enrollment: { ...enrollment, courseId: String(i) },
      title: 'Khóa ' + i,
    }));
  it('fetches 11 versions once, coalesces concurrent loads and reuses hits', async () => {
    const { progress, course, database } = setup();
    const input = entries(11);
    const read = () => progress.dashboardCoursesBatch(input, context);
    const [a, b] = await Promise.all([read(), read()]);
    expect(a).toEqual(b);
    expect(a.map((row) => row.course.title)).toEqual(
      input.map((row) => row.title),
    );
    expect(course.structures).toHaveBeenCalledTimes(1);
    expect(course.structure).not.toHaveBeenCalled();
    await progress.dashboardCoursesBatch(entries(13), context);
    expect(course.structures.mock.calls.map(([items]) => items.length)).toEqual(
      [11, 2],
    );
    expect(database.run).toHaveBeenCalledTimes(3);
  });
  it('bounds batches at 20 snapshots and four parallel requests', async () => {
    const { progress, course } = setup();
    let active = 0,
      peak = 0;
    const original = course.structures.getMockImplementation()!;
    course.structures.mockImplementation(async (inputs) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return original(inputs);
    });
    const rows = await progress.dashboardCoursesBatch(entries(100), context);
    expect(rows).toHaveLength(100);
    expect(peak).toBe(4);
    expect(course.structures.mock.calls.map(([items]) => items.length)).toEqual(
      [20, 20, 20, 20, 20],
    );
  });
  it('does not cache a failed batch', async () => {
    const { progress, course } = setup();
    course.structures.mockRejectedValueOnce(new Error('unavailable'));
    await expect(
      progress.dashboardCoursesBatch(entries(11), context),
    ).rejects.toThrow('unavailable');
    await expect(
      progress.dashboardCoursesBatch(entries(11), context),
    ).resolves.toHaveLength(11);
    expect(course.structures).toHaveBeenCalledTimes(2);
  });
  it('refuses mismatched policy versions despite parallel evidence reads', async () => {
    const { progress, course, database } = setup();
    course.structure.mockResolvedValue({
      ...structure,
      completionPolicy: {
        ...structure.completionPolicy,
        contentVersion: enrollment.contentVersion + 1,
      },
    });
    await expect(
      progress.dashboardCoursesBatch([entry], context),
    ).rejects.toMatchObject({
      response: { code: 'CONTENT_VERSION_MISMATCH' },
    });
    expect(database.run).toHaveBeenCalledTimes(1);
  });
  it('propagates upstream failure instead of returning a partial dashboard', async () => {
    const { progress, course, database } = setup();
    course.structure.mockRejectedValue(new Error('Course unavailable'));
    await expect(
      progress.dashboardCoursesBatch([entry], context),
    ).rejects.toThrow('Course unavailable');
    expect(database.run).toHaveBeenCalledTimes(1);
  });

  it('shares only the pinned structure and rereads evidence on every call', async () => {
    const { progress, course, database } = setup();
    const read = () => progress.dashboardCoursesBatch([entry], context);
    const result = await Promise.all([read(), read(), read()]);
    expect(result[1]).toEqual(result[0]);
    await read();
    expect(course.structure).toHaveBeenCalledTimes(1);
    expect(database.run).toHaveBeenCalledTimes(4);
    await expect(
      progress.dashboardCoursesBatch(
        [
          {
            ...entry,
            enrollment: {
              ...enrollment,
              contentVersion: enrollment.contentVersion + 1,
            },
          },
        ],
        context,
      ),
    ).rejects.toMatchObject({ response: { code: 'CONTENT_VERSION_MISMATCH' } });
    expect(course.structure).toHaveBeenCalledTimes(2);
  });
  it('rechecks the same enrollment snapshot when a new version is published', async () => {
    const { progress, course } = setup();
    await progress.dashboardCoursesBatch([entry], context);
    const published = {
      ...enrollment,
      publishedVersion: enrollment.contentVersion + 1,
    };
    course.structure.mockRejectedValueOnce(new Error('snapshot unavailable'));
    await expect(
      progress.dashboardCoursesBatch(
        [{ ...entry, enrollment: published }],
        context,
      ),
    ).rejects.toThrow('snapshot unavailable');
    expect(course.structure).toHaveBeenCalledTimes(2);
    expect(course.structure.mock.calls[1]![0].contentVersion).toBe(
      enrollment.contentVersion,
    );
  });
  it('retries failures immediately and reloads after 60 seconds', async () => {
    const { progress, course } = setup();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const read = () => progress.dashboardCoursesBatch([entry], context);
      course.structure.mockRejectedValueOnce(new Error('timeout'));
      await expect(read()).rejects.toThrow('timeout');
      await read();
      now.mockReturnValue(60999);
      await read();
      expect(course.structure).toHaveBeenCalledTimes(2);
      now.mockReturnValue(61000);
      await read();
      expect(course.structure).toHaveBeenCalledTimes(3);
    } finally {
      now.mockRestore();
    }
  });
});
