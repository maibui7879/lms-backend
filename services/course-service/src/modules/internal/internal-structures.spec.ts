import { parseContract } from '@lms/contracts';
import { InternalService } from './internal.service';
import { CompletionPolicyService } from '../completion-policy/completion-policy.service';

const courseId = '33333333-3333-4333-8333-333333333333';
const keys = [
  { courseId, contentVersion: 3 },
  { courseId, contentVersion: 1 },
];
function setup() {
  const query = jest.fn(
    async (_sql: string, [ids, versions]: [string[], number[]]) =>
      versions.map((requested, i) => ({
        id: ids[i] === courseId ? courseId : null,
        currentVersion: 3,
        initialVersion: 1,
        requested,
        revisionId: requested === 3 ? 'rev3' : null,
        chapters: [],
        lessons: [],
        items: [
          { id: requested === 3 ? 'new' : 'old', courseId, required: true },
        ],
        policy:
          requested === 3 ? { ...keys[0], requiredItemIds: ['custom'] } : null,
      })),
  );
  const courses = { manager: { query } };
  const unused = {} as never;
  const policy = new CompletionPolicyService(
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
  );
  return {
    service: new InternalService(
      courses as never,
      unused,
      unused,
      unused,
      unused,
      unused,
      policy,
    ),
    query,
  };
}
it('uses the exact revision and falls back to required items only for the initial version', async () => {
  const { service, query } = setup();
  const rows = await service.getLearningStructures(keys);
  expect(rows.map((r) => r.outline.revisionId)).toEqual(['rev3', courseId]);
  expect(rows.map((r) => r.completionPolicy.requiredItemIds)).toEqual([
    ['custom'],
    ['old'],
  ]);
  expect(query).toHaveBeenCalledTimes(1);
  expect(query).toHaveBeenCalledWith(
    expect.stringContaining('WITH ORDINALITY'),
    [
      [courseId, courseId],
      [3, 1],
    ],
  );
});
it.each([2, 4])(
  'fails the entire batch on missing snapshot %s',
  async (contentVersion) => {
    const { service, query } = setup();
    await expect(
      service.getLearningStructures([...keys, { courseId, contentVersion }]),
    ).rejects.toMatchObject({ status: 409 });
    expect(query).toHaveBeenCalledTimes(1);
  },
);
it('requires 1 to 20 distinct snapshot pairs', () => {
  expect(parseContract('CourseStructuresRequest', { snapshots: keys })).toEqual(
    { snapshots: keys },
  );
  for (const snapshots of [
    [],
    [keys[0], keys[0]],
    [{ courseId, contentVersion: 0 }],
    Array.from({ length: 21 }, (_, i) => ({ courseId, contentVersion: i + 1 })),
  ])
    expect(() =>
      parseContract('CourseStructuresRequest', { snapshots }),
    ).toThrow();
});

it('does not query an empty batch and refuses missing courses', async () => {
  const { service, query } = setup();
  await expect(service.getLearningStructures([])).resolves.toEqual([]);
  expect(query).not.toHaveBeenCalled();
  await expect(
    service.getLearningStructures([{ courseId: 'missing', contentVersion: 1 }]),
  ).rejects.toMatchObject({ status: 404 });
});
