const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parseContract } = require('../dist');
const document = require('../openapi/course.json');

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const base = {
  courseId: id,
  chapterId: id,
  quizId: id,
  instructorId: id,
  contentVersion: 3,
  assessmentVersion: 2,
  published: true,
  requiredForCompletion: false,
};

test('quiz references distinguish lesson placement from end-chapter placement', () => {
  parseContract('CourseContentReference', {
    ...base,
    placement: 'LESSON',
    lessonId: id,
    learningItemId: id,
  });
  parseContract('CourseContentReference', {
    ...base,
    placement: 'SECTION_END',
    lessonId: null,
    learningItemId: null,
  });
  for (const invalid of [
    { ...base, placement: 'LESSON', lessonId: null, learningItemId: null },
    { ...base, placement: 'SECTION_END', lessonId: id, learningItemId: id },
    { ...base, lessonId: id, learningItemId: id },
  ])
    assert.throws(() => parseContract('CourseContentReference', invalid));
});

test('quiz references require explicit course and version context', () => {
  parseContract('CourseContentReferenceQuery', {
    courseId: id,
    contentVersion: 3,
  });
  for (const invalid of [
    {},
    { courseId: id },
    { contentVersion: 3 },
    { courseId: id, contentVersion: 3, revisionId: id },
  ])
    assert.throws(() => parseContract('CourseContentReferenceQuery', invalid));
  const operation =
    document.paths['/api/v1/internal/quizzes/{id}/reference'].get;
  for (const name of ['courseId', 'contentVersion'])
    assert.equal(
      operation.parameters.find((p) => p.in === 'query' && p.name === name)
        .required,
      true,
    );
});
