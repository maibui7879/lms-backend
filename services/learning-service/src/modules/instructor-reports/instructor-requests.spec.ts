import { InstructorReportsService } from './instructor-reports.service';
import { CourseClient } from '../../integrations/course.client';
import { ProgressService } from '../progress/progress.service';
import { MasteryService } from '../mastery/mastery.service';
import { LearningDatabase } from '../../database/learning-database';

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
    {} as LearningDatabase,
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
    reports.list('a', { ...page, page: 2 }, context),
    reports.list('a', { ...page, limit: 100 }, context),
  ]);
  expect(learnerPage).toHaveBeenCalledTimes(6);
  await reports.list('a', page, context);
  expect(learnerPage).toHaveBeenCalledTimes(7);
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
