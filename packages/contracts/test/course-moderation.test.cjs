const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseContract, ENDPOINTS } = require('../dist');

test('moderation requires a bounded audit reason and current integer version', () => {
  const valid = { reason: 'Policy violation', expectedVersion: 1 };
  assert.doesNotThrow(() => parseContract('ModerateCourseRequest', valid));
  for (const invalid of [
    { reason: 'Policy violation' },
    { ...valid, reason: '' },
    { ...valid, reason: '   ' },
    { ...valid, reason: 'a'.repeat(2001) },
    { ...valid, expectedVersion: 0 },
    { ...valid, expectedVersion: 1.5 },
    { ...valid, expectedVersion: '1' },
    { ...valid, expectedVersion: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, status: 'SUSPENDED' },
  ])
    assert.throws(() => parseContract('ModerateCourseRequest', invalid));
});

test('learner rating accepts only integer stars and bounded optional comment', () => {
  for (const valid of [
    { rating: 1 },
    { rating: 5, comment: '' },
    { rating: 3, comment: 'a'.repeat(5000) },
  ])
    assert.doesNotThrow(() =>
      parseContract('WriteCourseRatingReviewRequest', valid),
    );
  for (const invalid of [
    { rating: 0 },
    { rating: 6 },
    { rating: 2.5 },
    { rating: '5' },
    { rating: 5, comment: null },
    { rating: 5, comment: 'a'.repeat(5001) },
    { rating: 5, courseId: 'extra' },
  ])
    assert.throws(() =>
      parseContract('WriteCourseRatingReviewRequest', invalid),
    );
  assert.doesNotThrow(() =>
    parseContract('CourseRatingSummaryData', {
      averageRating: null,
      reviewCount: 0,
    }),
  );
  assert.doesNotThrow(() =>
    parseContract('CourseRatingSummaryData', {
      averageRating: 4.5,
      reviewCount: 2,
    }),
  );
  assert.throws(() =>
    parseContract('CourseRatingSummaryData', {
      averageRating: 6,
      reviewCount: 1,
    }),
  );
});

test('learner ratings preserve authoring review endpoint and use separate schemas', () => {
  const reviews = ENDPOINTS.filter(
    (endpoint) => endpoint.path === '/api/v1/courses/{id}/learner-reviews',
  );
  assert.equal(reviews.length, 2);
  assert.equal(
    reviews.find((endpoint) => endpoint.method === 'post').response,
    'CourseRatingReviewData',
  );
  assert.ok(
    ENDPOINTS.some((endpoint) => endpoint.response === 'CourseReviewData'),
  );
  for (const action of ['suspend', 'unsuspend']) {
    const endpoint = ENDPOINTS.find(
      (endpoint) => endpoint.path === `/api/v1/admin/courses/{id}/${action}`,
    );
    assert.equal(endpoint.access, 'ADMIN');
    assert.equal(endpoint.request, 'ModerateCourseRequest');
  }
});
