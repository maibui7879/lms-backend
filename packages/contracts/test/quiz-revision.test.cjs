const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseContract } = require('../dist');

test('quiz authoring accepts optional immutable revision scope', () => {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const body = {
    courseId: id,
    chapterId: id,
    lessonId: id,
    placement: 'LESSON',
    title: 'Quiz',
    policy: {
      quizType: 'PRACTICE',
      durationSeconds: 600,
      passingScorePercent: 80,
      maxAttempts: 2,
      requiredForCompletion: false,
      shuffleQuestions: false,
      shuffleChoices: false,
      reviewPolicy: 'AFTER_SUBMISSION',
    },
  };
  parseContract('CreateQuizRequest', body);
  parseContract('CreateQuizRequest', { ...body, revisionId: id });
  assert.throws(() =>
    parseContract('CreateQuizRequest', { ...body, revisionId: 'invalid' }),
  );
  assert.throws(() =>
    parseContract('CreateQuizRequest', { ...body, revisionId: null }),
  );
  assert.throws(() =>
    parseContract('UpdateQuizRequest', { expectedVersion: 1, revisionId: id }),
  );
  parseContract('QuizData', {
    ...body,
    revisionId: id,
    id,
    instructorId: id,
    status: 'DRAFT',
    assessmentVersion: 1,
    version: 1,
  });
});
