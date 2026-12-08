const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseContract, ENDPOINTS, ERROR_HTTP_STATUS } = require('../dist');
const id = '11111111-1111-4111-8111-111111111111';

test('report business conflicts use the shared 409 error contract', () => {
  for (const code of ['REPORT_ALREADY_PENDING', 'INVALID_REPORT_TRANSITION']) {
    assert.equal(ERROR_HTTP_STATUS[code], 409);
    assert.doesNotThrow(() =>
      parseContract('ApiErrorResponse', {
        error: { code, message: 'Report conflict', details: {} },
        requestId: id,
        timestamp: '2026-11-30T00:00:00.000Z',
      }),
    );
  }
});

test('course report creation has bounded reason and optional description', () => {
  for (const valid of [
    { reason: 'Spam' },
    { reason: 'a'.repeat(200), description: 'a'.repeat(5000) },
    { reason: 'Spam', description: '' },
  ])
    assert.doesNotThrow(() =>
      parseContract('CreateCourseReportRequest', valid),
    );
  for (const invalid of [
    {},
    { reason: '' },
    { reason: ' \n ' },
    { reason: 'a'.repeat(201) },
    { reason: 3 },
    { reason: 'Spam', description: null },
    { reason: 'Spam', description: 'a'.repeat(5001) },
    { reason: 'Spam', reporterId: id },
  ])
    assert.throws(() => parseContract('CreateCourseReportRequest', invalid));
});

test('report review requires current integer version and terminal resolution', () => {
  for (const valid of [
    { status: 'IN_REVIEW', expectedVersion: 1 },
    { status: 'IN_REVIEW', resolution: '', expectedVersion: 1 },
    { status: 'RESOLVED', resolution: 'Fixed', expectedVersion: 2 },
    { status: 'DISMISSED', resolution: 'a'.repeat(2000), expectedVersion: 3 },
  ])
    assert.doesNotThrow(() =>
      parseContract('UpdateCourseReportRequest', valid),
    );
  for (const status of ['RESOLVED', 'DISMISSED']) {
    for (const resolution of [undefined, null, '', '   ', 'a'.repeat(2001)])
      assert.throws(() =>
        parseContract('UpdateCourseReportRequest', {
          status,
          resolution,
          expectedVersion: 1,
        }),
      );
  }
  for (const expectedVersion of [
    undefined,
    null,
    0,
    -1,
    1.5,
    '1',
    Number.MAX_SAFE_INTEGER + 1,
  ])
    assert.throws(() =>
      parseContract('UpdateCourseReportRequest', {
        status: 'IN_REVIEW',
        expectedVersion,
      }),
    );
  for (const invalid of [
    { status: 'PENDING', expectedVersion: 1 },
    { status: 'UNKNOWN', expectedVersion: 1 },
    { status: 'IN_REVIEW', expectedVersion: 1, resolution: 'a'.repeat(2001) },
    { status: 'IN_REVIEW', expectedVersion: 1, reviewedBy: id },
  ])
    assert.throws(() => parseContract('UpdateCourseReportRequest', invalid));
});

test('report responses and admin filters validate UUIDs and nullable review fields', () => {
  const report = {
    id,
    courseId: id,
    reporterId: id,
    reason: 'Spam',
    description: '',
    status: 'PENDING',
    resolution: null,
    reviewedBy: null,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
    resolvedAt: null,
    version: 1,
  };
  assert.doesNotThrow(() => parseContract('CourseReportData', report));
  assert.doesNotThrow(() =>
    parseContract('CourseReportData', {
      ...report,
      status: 'RESOLVED',
      resolution: 'Fixed',
      reviewedBy: id,
      resolvedAt: report.updatedAt,
    }),
  );
  for (const invalid of [
    { ...report, reviewedBy: 'invalid' },
    { ...report, reporterId: 'invalid' },
    { ...report, resolvedAt: 'yesterday' },
    { ...report, version: 0 },
  ])
    assert.throws(() => parseContract('CourseReportData', invalid));
  assert.doesNotThrow(() =>
    parseContract('CourseReportQuery', {
      status: 'PENDING',
      courseId: id,
      page: 1,
      limit: 100,
    }),
  );
  for (const invalid of [
    { status: 'OTHER' },
    { courseId: 'invalid' },
    { page: 0 },
    { limit: 101 },
    { reporterId: id },
  ])
    assert.throws(() => parseContract('CourseReportQuery', invalid));
});

test('course report endpoints carry exact schemas and access policies', () => {
  const entries = ENDPOINTS.filter(
    (endpoint) => endpoint.response === 'CourseReportData',
  );
  assert.equal(entries.length, 5);
  assert.equal(
    entries.find((endpoint) => endpoint.method === 'post').request,
    'CreateCourseReportRequest',
  );
  assert.equal(
    entries.find((endpoint) => endpoint.method === 'post').success,
    201,
  );
  assert.equal(
    entries.find((endpoint) => endpoint.method === 'patch').request,
    'UpdateCourseReportRequest',
  );
  assert.equal(
    entries.find((endpoint) => endpoint.path === '/api/v1/reports/me').query,
    'PageQuery',
  );
  assert.equal(
    entries.find((endpoint) => endpoint.path === '/api/v1/admin/course-reports')
      .query,
    'CourseReportQuery',
  );
  for (const entry of entries)
    assert.equal(
      entry.access,
      entry.path.startsWith('/api/v1/admin/') ? 'ADMIN' : 'AUTHENTICATED',
    );
});

test('report notification types use the existing generic event envelope', () => {
  for (const type of ['REPORT_SUBMITTED', 'REPORT_RESOLVED']) {
    assert.doesNotThrow(() =>
      parseContract('NotificationRequestedEvent', {
        eventId: id,
        eventType: 'notification.requested',
        version: 1,
        occurredAt: '2026-11-30T00:00:00.000Z',
        producer: 'course-service',
        correlationId: id,
        payload: {
          recipient: { kind: 'USER', userId: id },
          type,
          courseId: id,
          revisionId: null,
          resourceId: id,
          title: 'Report updated',
          message: 'Report status changed',
        },
      }),
    );
  }
});
