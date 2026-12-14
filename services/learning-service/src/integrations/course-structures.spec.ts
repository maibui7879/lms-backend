import { CourseClient } from './course.client';
import providers from '../../test/fixtures/learning-providers.mock.json';

const { enrollment, structure } = providers.course;
const context = {
  authorization: 'Bearer student',
  userId: enrollment.userId,
  requestId: 'test',
};
const client = new CourseClient();
const snapshots = [
  enrollment,
  { ...enrollment, contentVersion: enrollment.contentVersion + 1 },
];
const original = process.env.COURSE_SERVICE_TOKEN;
beforeEach(() => {
  process.env.COURSE_SERVICE_TOKEN = 'fixture';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (original === undefined) delete process.env.COURSE_SERVICE_TOKEN;
  else process.env.COURSE_SERVICE_TOKEN = original;
});
it('sends only snapshot keys with the service credential and rejects missing results', async () => {
  const fetcher = jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(Response.json({ data: [structure] }));
  await expect(client.structures(snapshots, context)).rejects.toMatchObject({
    response: { code: 'SERVICE_UNAVAILABLE' },
  });
  const [url, options] = fetcher.mock.calls[0]!;
  expect(new URL(url instanceof Request ? url.url : url).pathname).toBe(
    '/api/v1/internal/courses/structures',
  );
  expect(options?.method).toBe('POST');
  expect(options?.headers).toMatchObject({ Authorization: 'Bearer fixture' });
  expect(options?.body).toBe(
    JSON.stringify({
      snapshots: snapshots.map(({ courseId, contentVersion }) => ({
        courseId,
        contentVersion,
      })),
    }),
  );
});
it('rejects a different version even if the response count matches', async () => {
  jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(Response.json({ data: [structure, structure] }));
  await expect(client.structures(snapshots, context)).rejects.toMatchObject({
    response: { code: 'CONTENT_VERSION_MISMATCH' },
  });
});
