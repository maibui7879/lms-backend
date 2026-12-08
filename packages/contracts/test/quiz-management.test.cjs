const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ENDPOINTS, parseContract } = require('../dist');

const id = '11111111-1111-4111-8111-111111111111';
const item = {
  id,
  title: 'Quiz draft',
  courseId: id,
  chapterId: id,
  lessonId: null,
  questionCount: 0,
  status: 'DRAFT',
  createdAt: '2026-12-05T00:00:00.000Z',
  policy: {
    quizType: 'GRADED',
    durationSeconds: 900,
    passingScorePercent: 70,
    maxAttempts: 2,
    requiredForCompletion: true,
    shuffleQuestions: false,
    shuffleChoices: false,
    reviewPolicy: 'AFTER_SUBMISSION',
  },
};

test('instructor quiz list contract exposes only list metadata', () => {
  assert.deepEqual(
    parseContract('InstructorQuizQuery', {
      search: 'draft',
      courseId: id,
      page: 2,
      limit: 10,
    }),
    {
      search: 'draft',
      courseId: id,
      page: 2,
      limit: 10,
    },
  );
  assert.deepEqual(parseContract('InstructorQuizListItemData', item), item);
  assert.throws(() =>
    parseContract('InstructorQuizListItemData', {
      ...item,
      questions: [],
    }),
  );
  assert.equal(
    ENDPOINTS.find(
      (endpoint) => endpoint.operationId === 'listInstructorQuizzes',
    ).path,
    '/api/v1/quizzes/mine',
  );
});
