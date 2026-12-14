const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ENDPOINTS, parseContract } = require('../dist');

test('Learning content hints preserve legacy callers and document a positive snapshot version', () => {
  const courseId = '33333333-3333-4333-8333-333333333333';
  assert.deepEqual(parseContract('LearningContentQuery', {}), {});
  assert.deepEqual(
    parseContract('LearningContentQuery', { courseId, contentVersion: 1 }),
    { courseId, contentVersion: 1 },
  );
  for (const contentVersion of [0, -1, 1.5])
    assert.throws(() =>
      parseContract('LearningContentQuery', { courseId, contentVersion }),
    );
  for (const operation of [
    'getLessonProgress',
    'completeLesson',
    'completeItem',
  ]) {
    const endpoint = ENDPOINTS.find((e) => e.operationId === operation);
    assert.equal(endpoint.query, 'LearningContentQuery');
    assert.equal(endpoint.access, 'ENROLLED');
  }
});
