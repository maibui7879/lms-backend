import { parseContract } from '@lms/contracts';
import { InternalService } from './internal.service';
import { CompletionPolicyService } from '../completion-policy/completion-policy.service';

const courseId = '33333333-3333-4333-8333-333333333333';
const keys = [
  { courseId, contentVersion: 3 },
  { courseId, contentVersion: 1 },
];
function setup() {
  const courses = {
    findBy: jest.fn(async () => [
      { id: courseId, contentVersion: 3, initialPublishedContentVersion: 1 },
    ]),
  };
  const revisions = {
    findBy: jest.fn(async () => [{ ...keys[0], id: 'rev3' }]),
  };
  const chapters = { find: jest.fn(async () => []) };
  const lessons = { find: jest.fn(async () => []) };
  const items = {
    find: jest.fn(async () => [
      { id: 'old', courseId, required: true, revisionId: null },
      { id: 'new', courseId, required: true, revisionId: 'rev3' },
    ]),
  };
  const policies = {
    findBy: jest.fn(async () => [{ ...keys[0], requiredItemIds: ['custom'] }]),
  };
  const policy = new CompletionPolicyService(
    policies as never,
    courses as never,
    revisions as never,
    chapters as never,
    lessons as never,
    items as never,
  );
  return {
    service: new InternalService(
      courses as never,
      revisions as never,
      chapters as never,
      lessons as never,
      items as never,
      {} as never,
      policy,
    ),
    policies,
    items,
  };
}
it('uses the exact revision and falls back to required items only for the initial version', async () => {
  const { service, policies, items } = setup();
  const rows = await service.getLearningStructures(keys);
  expect(rows.map((r) => r.outline.revisionId)).toEqual(['rev3', courseId]);
  expect(rows.map((r) => r.completionPolicy.requiredItemIds)).toEqual([
    ['custom'],
    ['old'],
  ]);
  expect(policies.findBy).toHaveBeenCalledTimes(1);
  expect(items.find).toHaveBeenCalledTimes(1);
});
it.each([2, 4])(
  'fails the entire batch on missing snapshot %s',
  async (contentVersion) => {
    const { service, items } = setup();
    await expect(
      service.getLearningStructures([...keys, { courseId, contentVersion }]),
    ).rejects.toMatchObject({ status: 409 });
    expect(items.find).not.toHaveBeenCalled();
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
