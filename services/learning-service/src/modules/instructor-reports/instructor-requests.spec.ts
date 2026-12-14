import { InstructorReportsService } from './instructor-reports.service';
import { CourseClient } from '../../integrations/course.client';
import { ProgressService } from '../progress/progress.service';
import { MasteryService } from '../mastery/mastery.service';
import { IdentityClient } from '../../integrations/identity.client';

const context = {
  userId: 'teacher',
  authorization: 'Bearer session-a',
  requestId: 'a',
};
const page = { page: 1, limit: 20 };
function setup() {
  const learnerPage = jest.fn(async () => ({ items: [], ...page, total: 0 }));
  const reports = new InstructorReportsService(
    { learnerPage } as unknown as CourseClient,
    { reportingProgressBatch: async () => [] } as unknown as ProgressService,
    {} as MasteryService,
    { learnerNames: async () => new Map() } as unknown as IdentityClient,
  );
  return { reports, learnerPage };
}
it('INS shares only matching active reads and releases the result immediately', async () => {
  const { reports, learnerPage } = setup();
  await Promise.all([
    reports.list('a', page, context),
    reports.list('a', page, { ...context, requestId: 'other' }),
    reports.list('a', page, { ...context, authorization: 'Bearer session-b' }),
    reports.list('a', page, { ...context, userId: 'different' }),
    reports.list('b', page, context),
    reports.list('a', { ...page, page: 6 }, context),
    reports.list('a', { ...page, limit: 100 }, context),
  ]);
  expect(learnerPage).toHaveBeenCalledTimes(5);
  await reports.list('a', page, context);
  expect(learnerPage).toHaveBeenCalledTimes(6);
});
it('INS allows retry after a failed shared request', async () => {
  const { reports, learnerPage } = setup();
  learnerPage.mockRejectedValueOnce(new Error('Course unavailable'));
  const read = () => reports.list('a', page, context);
  const results = await Promise.allSettled([read(), read()]);
  expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
  await expect(read()).resolves.toMatchObject({ total: 0 });
  expect(learnerPage).toHaveBeenCalledTimes(2);
});

it('INS computes the overview once and keeps earlier enrollment versions separate', async () => {
  const course = {
    getCourse: async () => ({
      instructorId: context.userId,
      status: 'PUBLISHED',
      contentVersion: 2,
    }),
    learnerPage: async (
      _id: string,
      _ctx: unknown,
      { page }: { page: number },
    ) => ({
      items:
        page === 1
          ? [1, 2].map((contentVersion) => ({
              userId: String(contentVersion),
              enrollment: { courseId: 'a', contentVersion },
            }))
          : [],
      total: 2,
    }),
  };
  const reportStructures = jest.fn(
    async (versions: { contentVersion: number }[]) =>
      versions.map((e) => (e.contentVersion === 2 ? 'published' : 'old')),
  );
  const reportingProgressBatch = jest.fn(
    async (
      _entries: unknown,
      _ctx: unknown,
      versions: Map<string, Promise<string>>,
    ) => {
      expect(await versions.get('a:1')).toBe('old');
      expect(await versions.get('a:2')).toBe('published');
      return [0, 100].map((lessonProgressPercent, index) => ({
        progress: {
          userId: String(index + 1),
          lessonProgressPercent,
          status: lessonProgressPercent ? 'COMPLETED' : 'NOT_STARTED',
        },
        finishedLessons: [],
        evidence: { attempts: [] },
      }));
    },
  );
  const learnerNames = jest.fn(async () => new Map([['2', 'An']]));
  const reports = new InstructorReportsService(
    course as unknown as CourseClient,
    { reportStructures, reportingProgressBatch } as unknown as ProgressService,
    {} as MasteryService,
    { learnerNames } as unknown as IdentityClient,
  );
  const result = await reports.overview('a', {}, context);
  expect(result.statistics).toMatchObject({
    enrolledCount: 2,
    completedCount: 1,
    averageProgressPercent: 50,
  });
  expect(result.analytics.enrolledCount).toBe(2);
  expect(learnerNames).toHaveBeenCalledWith(['1', '2'], context.requestId);
  expect(result.learners.items.map((row) => row.displayName)).toEqual([
    null,
    'An',
  ]);
  expect(reportingProgressBatch).toHaveBeenCalledTimes(1);
  expect(reportStructures).toHaveBeenCalledWith(
    [
      { courseId: 'a', contentVersion: 1 },
      { courseId: 'a', contentVersion: 2 },
    ],
    context,
  );
});
