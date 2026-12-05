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
    const course = { structure: jest.fn(async () => structure) };
    const manager = {
      getRepository: jest.fn(() => ({
        find: jest.fn(async () => []),
        findBy: jest.fn(async () => []),
      })),
    } as unknown as EntityManager;
    const database = {
      readSnapshot: jest.fn(
        async (
          read: (manager: EntityManager, asOf: number) => Promise<unknown>,
        ) => read(manager, Date.parse('2026-12-02T00:00:00Z')),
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
    expect(database.readSnapshot).toHaveBeenCalledTimes(1);
  });
  it('skips Course and PostgreSQL for an empty dashboard', async () => {
    const { progress, course, database } = setup();
    expect(await progress.dashboardCoursesBatch([], context)).toEqual([]);
    expect(course.structure).not.toHaveBeenCalled();
    expect(database.readSnapshot).not.toHaveBeenCalled();
  });
  it('bounds concurrent Course reads to four and preserves each course title', async () => {
    const { progress, course, database } = setup();
    let active = 0,
      peak = 0;
    course.structure.mockImplementation(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return structure;
    });
    const rows = await progress.dashboardCoursesBatch(
      Array.from({ length: 9 }, (_, i) => ({ ...entry, title: `Khóa ${i}` })),
      context,
    );
    expect(peak).toBe(4);
    expect(rows.map((r) => r.course.title)).toEqual(
      Array.from({ length: 9 }, (_, i) => `Khóa ${i}`),
    );
    expect(database.readSnapshot).toHaveBeenCalledTimes(1);
  });
  it('refuses mismatched policy versions before reading evidence', async () => {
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
    expect(database.readSnapshot).not.toHaveBeenCalled();
  });
  it('propagates upstream failure instead of returning a partial dashboard', async () => {
    const { progress, course, database } = setup();
    course.structure.mockRejectedValue(new Error('Course unavailable'));
    await expect(
      progress.dashboardCoursesBatch([entry], context),
    ).rejects.toThrow('Course unavailable');
    expect(database.readSnapshot).not.toHaveBeenCalled();
  });
});
