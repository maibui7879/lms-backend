/* Run against a dedicated, local *_test database. No production credentials. */
require('reflect-metadata');
const assert = require('node:assert/strict');
const {
  randomUUID,
  generateKeyPairSync,
  sign,
  verify,
} = require('node:crypto');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { resolve, join } = require('node:path');
const { mkdirSync, writeFileSync } = require('node:fs');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const {
  elevenCourseProgress,
} = require('./fixtures/eleven-course-progress.cjs');
const providers = require('./fixtures/learning-providers.mock.json');

const url = new URL(process.env.TEST_DATABASE_URL || 'http://invalid');
assert(
  ['127.0.0.1', 'localhost'].includes(url.hostname) &&
    url.pathname.endsWith('_test'),
  'TEST_DATABASE_URL must target a dedicated local *_test PostgreSQL database',
);
const fixtures = elevenCourseProgress();
const user = providers.identity.studentB;
const identity = generateKeyPairSync('rsa', { modulusLength: 2048 });
const service = generateKeyPairSync('rsa', { modulusLength: 2048 });
const metrics = { sql: 0, structures: 0, enrollmentPages: 0, identity: 0 };
const checks = [];
const measurements = [];
const warmups = [];
let measuring = false;
let allowEnrollment = true;
let failOutbox = false;
function jwt(claims) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(
    JSON.stringify({ alg: 'RS256', typ: 'JWT' }),
  ).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: 'identity-service',
      iat: now,
      exp: now + 3600,
      ...claims,
    }),
  ).toString('base64url');
  const input = `${header}.${payload}`;
  return `Bearer ${input}.${sign('RSA-SHA256', Buffer.from(input), identity.privateKey).toString('base64url')}`;
}
const authorization = jwt({ sub: user.id, email: user.email, role: user.role });
function verifiedService(request) {
  const [header, payload, signature] = (request.headers.authorization || '')
    .slice(7)
    .split('.');
  if (
    !signature ||
    !verify(
      'RSA-SHA256',
      Buffer.from(`${header}.${payload}`),
      service.publicKey,
      Buffer.from(signature, 'base64url'),
    )
  )
    return false;
  const claims = JSON.parse(Buffer.from(payload, 'base64url'));
  return claims.aud === 'identity-service' && claims.scope === 'getUserAccess';
}

async function mockProviders() {
  const server = createServer((req, res) => {
    const parsed = new URL(req.url, 'http://fixture');
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data }));
    };
    if (parsed.pathname === `/api/v1/internal/users/${user.id}/access`) {
      if (!verifiedService(req)) return send(401, {});
      if (measuring) metrics.identity++;
      return send(200, { userId: user.id, role: user.role, status: 'ACTIVE' });
    }
    if (parsed.pathname === '/api/v1/enrollments/me') {
      if (req.headers.authorization !== authorization) return send(401, {});
      if (measuring) metrics.enrollmentPages++;
      const page = Number(parsed.searchParams.get('page'));
      const limit = Number(parsed.searchParams.get('limit'));
      const items = allowEnrollment
        ? fixtures.map(({ enrollment, course }) => ({ enrollment, course }))
        : [];
      return send(200, {
        page,
        limit,
        total: items.length,
        items: items.slice((page - 1) * limit, page * limit),
      });
    }
    const match = /^\/api\/v1\/internal\/courses\/([^/]+)\/structure$/.exec(
      parsed.pathname,
    );
    if (match) {
      if (req.headers.authorization !== 'Bearer fixture-course-only')
        return send(401, {});
      if (measuring) metrics.structures++;
      const entry = fixtures.find(({ course }) => course.id === match[1]);
      if (
        !entry ||
        Number(parsed.searchParams.get('contentVersion')) !==
          entry.enrollment.contentVersion
      )
        return send(404, {});
      return send(200, entry.structure);
    }
    return send(404, {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: process.env.TEST_DATABASE_URL,
    COURSE_URL: origin,
    COURSE_SERVICE_TOKEN: 'fixture-course-only',
    IDENTITY_URL: origin,
    JWT_ISSUER: 'identity-service',
    JWT_PUBLIC_KEY: identity.publicKey
      .export({ type: 'spki', format: 'pem' })
      .toString(),
    IDENTITY_INTERNAL_JWT_PRIVATE_KEY: service.privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString(),
  });
  return server;
}

async function build(directory) {
  const cls = (file, name) => require(join(directory, `${file}.js`))[name];
  const Database = cls('database/learning-database', 'LearningDatabase');
  const source = cls(
    'database/learning-database',
    'createLearningDataSource',
  )(process.env.TEST_DATABASE_URL);
  await source.initialize();
  await source.runMigrations();
  const db = new Database();
  db.connection = Promise.resolve(source);
  // Count completed SQL statements through TypeORM's own logger.
  source.logger = {
    logQuery: (sql) => {
      if (measuring) metrics.sql++;
      if (failOutbox && /INSERT INTO "learning_notification_outbox"/.test(sql))
        throw Error('Injected outbox insert failure');
    },
    logQueryError() {},
    logQuerySlow() {},
    logSchemaBuild() {},
    logMigration() {},
    log() {},
  };
  const Course = cls('integrations/course.client', 'CourseClient');
  const Progress = cls('modules/progress/progress.service', 'ProgressService');
  const Controller = cls(
    'modules/progress/progress.controller',
    'ProgressController',
  );
  const Identity = cls('integrations/identity.client', 'IdentityClient');
  const repo = (p, name) => new (cls(p, name))(db);
  const items = repo(
    'modules/progress/repositories/item-completions.repository',
    'ItemCompletionsRepository',
  );
  const lessons = repo(
    'modules/progress/repositories/lesson-completions.repository',
    'LessonCompletionsRepository',
  );
  const resumes = repo(
    'modules/progress/repositories/learning-resume.repository',
    'LearningResumeRepository',
  );
  const progress = new Progress(
    new Course(),
    items,
    repo(
      'modules/progress-sync/repositories/assessment-attempts.repository',
      'AssessmentAttemptsRepository',
    ),
    lessons,
    resumes,
    repo(
      'modules/progress/repositories/course-item-migrations.repository',
      'CourseItemMigrationsRepository',
    ),
    db,
  );
  class HarnessModule {}
  Module({
    controllers: [Controller],
    providers: [{ provide: Progress, useValue: progress }, Identity],
  })(HarnessModule);
  const app = await NestFactory.create(HarnessModule, { logger: false });
  app.use(cls('common/request-context', 'requestContext'));
  await app.listen(0, '127.0.0.1');
  const origin = await app.getUrl();
  async function put(
    entry,
    kind,
    id,
    body = {},
    token = authorization,
    scope = entry.course.id,
  ) {
    const started = performance.now();
    const response = await fetch(
      `${origin}/api/v1/learning/${kind}/${id}/completion?courseId=${scope}`,
      {
        method: 'PUT',
        headers: { Authorization: token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ completed: true, contentVersion: 1, ...body }),
        signal: AbortSignal.timeout(8000),
      },
    );
    const payload = await response.json();
    return {
      status: response.status,
      ms: Math.round((performance.now() - started) * 100) / 100,
      payload,
    };
  }
  async function reset(entry) {
    const { enrollmentId } = entry.enrollment;
    for (const table of [
      'learning_item_completions',
      'learning_lesson_completions',
      'learning_resume_checkpoints',
      'learning_notification_context',
      'learning_completion_notification_claims',
    ]) {
      await source.query(`DELETE FROM ${table} WHERE enrollment_id=$1`, [
        enrollmentId,
      ]);
    }
    await source.query(
      "DELETE FROM learning_notification_outbox WHERE event->'payload'->>'courseId'=$1",
      [entry.course.id],
    );
    await source.query(
      'DELETE FROM learning_assessment_attempts WHERE course_id=$1',
      [entry.course.id],
    );
  }
  async function grades(entry) {
    for (const payload of entry.grades) {
      await source.query(
        `INSERT INTO learning_assessment_attempts (attempt_id,assessment_version,event_id,user_id,course_id,graded_at,result)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          payload.attemptId,
          payload.assessmentVersion,
          randomUUID(),
          payload.userId,
          payload.courseId,
          payload.gradedAt,
          payload,
        ],
      );
    }
  }
  async function getProgress(entry) {
    const r = await fetch(
      `${origin}/api/v1/learning/courses/${entry.course.id}/progress`,
      { headers: { Authorization: authorization } },
    );
    assert.equal(r.status, 200);
    return (await r.json()).data;
  }
  return {
    source,
    put,
    reset,
    grades,
    getProgress,
    items,
    lessons,
    resumes,
    async close() {
      await app.close();
      await db.onApplicationShutdown();
    },
  };
}

function ok(result, message) {
  assert.equal(
    result.status,
    200,
    `${message}: ${JSON.stringify(result.payload)}`,
  );
  return result.payload.data;
}
async function test(name, action) {
  await action();
  checks.push(name);
  process.stdout.write(`PASS ${name}\n`);
}
async function functional(runner) {
  const e = fixtures[10];
  await runner.reset(e);
  await test('reject missing/invalid authentication', async () => {
    assert.equal(
      (await runner.put(e, 'items', e.firstItem.id, {}, '')).status,
      401,
    );
  });
  await test('reject unenrolled learner even with valid course hint', async () => {
    allowEnrollment = false;
    try {
      assert.equal((await runner.put(e, 'items', e.firstItem.id)).status, 403);
    } finally {
      allowEnrollment = true;
    }
  });
  await test('reject item from another course and wrong contentVersion', async () => {
    assert.equal(
      (
        await runner.put(
          e,
          'items',
          e.firstItem.id,
          {},
          authorization,
          fixtures[0].course.id,
        )
      ).status,
      404,
    );
    assert.equal(
      (await runner.put(e, 'items', e.firstItem.id, { contentVersion: 2 }))
        .status,
      409,
    );
  });
  await test('reject completing a locked chapter', async () => {
    assert.equal((await runner.put(e, 'items', e.lastItem.id)).status, 403);
    assert.equal((await runner.put(e, 'lessons', e.lessons[1].id)).status, 403);
  });
  await test('reject lesson before required items and forbid manual quiz completion', async () => {
    assert.equal((await runner.put(e, 'lessons', e.lessons[0].id)).status, 409);
    assert.equal((await runner.put(e, 'items', e.quizItem.id)).status, 403);
  });
  await test('first item and replay preserve completedAt; lesson needs explicit PUT', async () => {
    const first = ok(
      await runner.put(e, 'items', e.firstItem.id),
      'first item',
    );
    const replay = ok(
      await runner.put(e, 'items', e.firstItem.id),
      'item replay',
    );
    assert.deepEqual(replay, first);
    const rows = await runner.source.query(
      'SELECT * FROM learning_lesson_completions WHERE enrollment_id=$1',
      [e.enrollment.enrollmentId],
    );
    assert.equal(rows.length, 0);
  });
  await test('first lesson and replay preserve completedAt and 100% lesson does not bypass quiz', async () => {
    const first = ok(
      await runner.put(e, 'lessons', e.lessons[0].id),
      'first lesson',
    );
    assert.deepEqual(
      ok(await runner.put(e, 'lessons', e.lessons[0].id), 'lesson replay'),
      first,
    );
    assert.equal((await runner.put(e, 'items', e.lastItem.id)).status, 403);
    assert.notEqual((await runner.getProgress(e)).status, 'COMPLETED');
  });
  await test('passing quizzes unlock next chapter; final lesson emits exactly one completion outbox', async () => {
    await runner.grades(e);
    ok(await runner.put(e, 'items', e.lastItem.id), 'second chapter');
    assert.notEqual((await runner.getProgress(e)).status, 'COMPLETED');
    ok(await runner.put(e, 'lessons', e.lessons[1].id), 'last lesson');
    assert.equal((await runner.getProgress(e)).status, 'COMPLETED');
    const counts = await runner.source.query(
      `SELECT count(*)::int AS count FROM learning_notification_outbox WHERE event->'payload'->>'courseId'=$1`,
      [e.course.id],
    );
    assert.equal(counts[0].count, 1);
  });
  await test('eight concurrent item replays and eight lesson replays produce no duplicate rows/events', async () => {
    const rows = await Promise.all(
      Array.from({ length: 8 }, () => runner.put(e, 'items', e.firstItem.id)),
    );
    const lessons = await Promise.all(
      Array.from({ length: 8 }, () =>
        runner.put(e, 'lessons', e.lessons[1].id),
      ),
    );
    for (const row of [...rows, ...lessons]) ok(row, 'concurrent replay');
    assert.equal(new Set(rows.map((r) => r.payload.data.completedAt)).size, 1);
    assert.equal(
      new Set(lessons.map((r) => r.payload.data.completedAt)).size,
      1,
    );
    const [counts] = await runner.source.query(
      `SELECT (SELECT count(*)::int FROM learning_item_completions WHERE enrollment_id=$1) AS items,
      (SELECT count(*)::int FROM learning_lesson_completions WHERE enrollment_id=$1) AS lessons,
      (SELECT count(*)::int FROM learning_notification_outbox WHERE event->'payload'->>'courseId'=$2) AS events`,
      [e.enrollment.enrollmentId, e.course.id],
    );
    assert.deepEqual(counts, { items: 2, lessons: 2, events: 1 });
  });
  await test('concurrent FIRST item saves keep a single timestamp and row', async () => {
    await runner.reset(e);
    const rows = await Promise.all(
      Array.from({ length: 8 }, () => runner.put(e, 'items', e.firstItem.id)),
    );
    rows.forEach((r) => ok(r, 'concurrent first save'));
    assert.equal(new Set(rows.map((r) => r.payload.data.completedAt)).size, 1);
    const [count] = await runner.source.query(
      'SELECT count(*)::int AS n FROM learning_item_completions WHERE enrollment_id=$1',
      [e.enrollment.enrollmentId],
    );
    assert.equal(count.n, 1);
  });
  await test('outbox failure rolls back final lesson AND claim; retry completes once', async () => {
    await runner.grades(e);
    ok(await runner.put(e, 'lessons', e.lessons[0].id), 'lesson one');
    ok(await runner.put(e, 'items', e.lastItem.id), 'item two');
    failOutbox = true;
    try {
      assert.equal(
        (await runner.put(e, 'lessons', e.lessons[1].id)).status,
        503,
      );
    } finally {
      failOutbox = false;
    }
    const [row] = await runner.source.query(
      `SELECT (SELECT count(*)::int FROM learning_lesson_completions WHERE enrollment_id=$1 AND lesson_id=$2) AS lessons,
      (SELECT count(*)::int FROM learning_completion_notification_claims WHERE enrollment_id=$1) AS claims`,
      [e.enrollment.enrollmentId, e.lessons[1].id],
    );
    assert.deepEqual(row, { lessons: 0, claims: 0 });
    ok(await runner.put(e, 'lessons', e.lessons[1].id), 'retry last lesson');
    assert.equal((await runner.getProgress(e)).status, 'COMPLETED');
  });
  await test('concurrent FIRST final lesson saves issue one notification', async () => {
    await runner.reset(e);
    await runner.grades(e);
    ok(await runner.put(e, 'items', e.firstItem.id), 'first');
    ok(await runner.put(e, 'lessons', e.lessons[0].id), 'first lesson');
    ok(await runner.put(e, 'items', e.lastItem.id), 'last item');
    const rows = await Promise.all(
      Array.from({ length: 8 }, () =>
        runner.put(e, 'lessons', e.lessons[1].id),
      ),
    );
    rows.forEach((r) => ok(r, 'concurrent last lesson'));
    assert.equal(new Set(rows.map((r) => r.payload.data.completedAt)).size, 1);
    const [count] = await runner.source.query(
      `SELECT count(*)::int AS n FROM learning_notification_outbox WHERE event->'payload'->>'courseId'=$1`,
      [e.course.id],
    );
    assert.equal(count.n, 1);
  });
  await test('eligible legacy item/lesson rows are promoted without changing completion time', async () => {
    await runner.reset(e);
    const completedAt = new Date(
      Date.parse(e.enrollment.enrolledAt) + 60000,
    ).toISOString();
    await runner.source.query(
      `INSERT INTO learning_item_completions
      (enrollment_id,content_version,enrolled_at,learning_item_id,completed_at)
      VALUES ($1,1,'0001-01-01T00:00:00Z',$2,$3)`,
      [e.enrollment.enrollmentId, e.firstItem.id, completedAt],
    );
    await runner.source.query(
      `INSERT INTO learning_lesson_completions
      (enrollment_id,content_version,enrolled_at,lesson_id,completed_at)
      VALUES ($1,1,'0001-01-01T00:00:00Z',$2,$3)`,
      [e.enrollment.enrollmentId, e.lessons[0].id, completedAt],
    );
    assert.equal(
      ok(await runner.put(e, 'items', e.firstItem.id), 'legacy item')
        .completedAt,
      completedAt,
    );
    assert.equal(
      ok(await runner.put(e, 'lessons', e.lessons[0].id), 'legacy lesson')
        .completedAt,
      completedAt,
    );
    for (const table of [
      'learning_item_completions',
      'learning_lesson_completions',
    ]) {
      const rows = await runner.source.query(
        `SELECT enrolled_at FROM ${table} WHERE enrollment_id=$1`,
        [e.enrollment.enrollmentId],
      );
      assert.equal(rows.length, 1);
      assert.equal(
        rows[0].enrolled_at.toISOString(),
        new Date(e.enrollment.enrolledAt).toISOString(),
      );
    }
  });
  await test('existing scoped rows win when legacy rows also exist, without primary-key collision', async () => {
    const legacyAt = new Date(
      Date.parse(e.enrollment.enrolledAt) + 30000,
    ).toISOString();
    await runner.source.query(
      `INSERT INTO learning_item_completions
      (enrollment_id,content_version,enrolled_at,learning_item_id,completed_at)
      VALUES ($1,1,'0001-01-01T00:00:00Z',$2,$3)`,
      [e.enrollment.enrollmentId, e.firstItem.id, legacyAt],
    );
    await runner.source.query(
      `INSERT INTO learning_lesson_completions
      (enrollment_id,content_version,enrolled_at,lesson_id,completed_at)
      VALUES ($1,1,'0001-01-01T00:00:00Z',$2,$3)`,
      [e.enrollment.enrollmentId, e.lessons[0].id, legacyAt],
    );
    const expected = new Date(
      Date.parse(e.enrollment.enrolledAt) + 60000,
    ).toISOString();
    assert.equal(
      ok(await runner.put(e, 'items', e.firstItem.id), 'scoped item')
        .completedAt,
      expected,
    );
    assert.equal(
      ok(await runner.put(e, 'lessons', e.lessons[0].id), 'scoped lesson')
        .completedAt,
      expected,
    );
  });
  await test('a new enrollment start cannot reuse an older item or lesson completion', async () => {
    const oldStart = e.enrollment.enrolledAt;
    e.enrollment.enrolledAt = new Date().toISOString();
    try {
      assert.equal(
        (await runner.put(e, 'lessons', e.lessons[0].id)).status,
        409,
      );
      const item = ok(
        await runner.put(e, 'items', e.firstItem.id),
        'new start item',
      );
      const lesson = ok(
        await runner.put(e, 'lessons', e.lessons[0].id),
        'new start lesson',
      );
      assert(
        Date.parse(item.completedAt) >= Date.parse(e.enrollment.enrolledAt),
      );
      assert(
        Date.parse(lesson.completedAt) >= Date.parse(e.enrollment.enrolledAt),
      );
      for (const table of [
        'learning_item_completions',
        'learning_lesson_completions',
      ]) {
        const [row] = await runner.source.query(
          `SELECT count(*)::int AS n FROM ${table} WHERE enrollment_id=$1 AND enrolled_at=$2`,
          [e.enrollment.enrollmentId, e.enrollment.enrolledAt],
        );
        assert.equal(row.n, 1);
      }
    } finally {
      e.enrollment.enrolledAt = oldStart;
    }
  });
  await test('shared legacy scope still reads and promotes a resume checkpoint with its revision', async () => {
    await runner.reset(e);
    await runner.source.query(
      `INSERT INTO learning_resume_checkpoints
      (enrollment_id,content_version,enrolled_at,lesson_id,learning_item_id,position_seconds,updated_at,revision)
      VALUES ($1,1,'0001-01-01T00:00:00Z',$2,$3,30,CURRENT_TIMESTAMP,7)`,
      [e.enrollment.enrollmentId, e.lessons[0].id, e.firstItem.id],
    );
    assert.equal((await runner.resumes.find(e.enrollment)).revision, 7);
    const saved = await runner.resumes.save(
      e.enrollment,
      {
        lessonId: e.lessons[0].id,
        learningItemId: e.firstItem.id,
        positionSeconds: 45,
        expectedRevision: 7,
      },
      { courseId: e.course.id, migrationCount: 0 },
    );
    assert.equal(saved.revision, 8);
    assert.equal(saved.positionSeconds, 45);
    const read = await runner.resumes.find(e.enrollment);
    assert.equal(
      read.enrolledAt.toISOString(),
      new Date(e.enrollment.enrolledAt).toISOString(),
    );
  });
  await test('the saved ITEM also triggers completion when stored lessons and quizzes already qualify', async () => {
    await runner.reset(e);
    await runner.grades(e);
    ok(await runner.put(e, 'items', e.firstItem.id), 'first item');
    for (const lesson of e.lessons)
      await runner.source.query(
        `INSERT INTO learning_lesson_completions
      (enrollment_id,content_version,enrolled_at,lesson_id) VALUES ($1,1,$2,$3)`,
        [e.enrollment.enrollmentId, e.enrollment.enrolledAt, lesson.id],
      );
    assert.notEqual((await runner.getProgress(e)).status, 'COMPLETED');
    ok(await runner.put(e, 'items', e.lastItem.id), 'last item notification');
    assert.equal((await runner.getProgress(e)).status, 'COMPLETED');
    const [row] = await runner.source.query(
      `SELECT count(*)::int AS n FROM learning_notification_outbox WHERE event->'payload'->>'courseId'=$1`,
      [e.course.id],
    );
    assert.equal(row.n, 1);
  });
}

async function benchmarkBlock(runner, label, run, position) {
  // Full HTTP requests including valid learner JWT, Identity access, Course HTTP,
  // versioned snapshot, real PostgreSQL transaction and response serialization.
  const e = fixtures[position - 1];
  await runner.reset(e);
  let itemFirst, lessonFirst, finalFirst;
  for (const [operation, kind, id] of [
    ['item-first', 'items', e.firstItem.id],
    ['item-replay', 'items', e.firstItem.id],
    ['lesson-first', 'lessons', e.lessons[0].id],
    ['lesson-replay', 'lessons', e.lessons[0].id],
    ['final-lesson-first', 'lessons', e.lessons[1].id],
    ['final-lesson-replay', 'lessons', e.lessons[1].id],
  ]) {
    if (operation === 'final-lesson-first') {
      await runner.grades(e);
      ok(await runner.put(e, 'items', e.lastItem.id), 'prepare last lesson');
    }
    Object.keys(metrics).forEach((key) => (metrics[key] = 0));
    measuring = true;
    let result;
    try {
      result = await runner.put(e, kind, id);
    } finally {
      measuring = false;
    }
    const data = ok(result, `${label} ${operation}`);
    if (operation === 'item-first') itemFirst = data;
    if (operation === 'lesson-first') lessonFirst = data;
    if (operation === 'final-lesson-first') finalFirst = data;
    if (operation === 'item-replay') assert.deepEqual(data, itemFirst);
    if (operation === 'lesson-replay') assert.deepEqual(data, lessonFirst);
    if (operation === 'final-lesson-replay') assert.deepEqual(data, finalFirst);
    assert.equal(metrics.structures, 1);
    (run ? measurements : warmups).push({
      label,
      run,
      position,
      operation,
      ms: result.ms,
      status: result.status,
      ...metrics,
    });
  }
  const [count] = await runner.source.query(
    `SELECT count(*)::int AS n FROM learning_notification_outbox WHERE event->'payload'->>'courseId'=$1`,
    [e.course.id],
  );
  assert.equal(
    count.n,
    1,
    'exactly one outbox event after measured final lesson and replay',
  );
}

async function main() {
  const [before, after, output] = process.argv.slice(2).map((p) => resolve(p));
  assert(
    before && after && output,
    'Usage: node prg01-put.postgres.cjs <before-build> <after-build> <output-directory>',
  );
  const server = await mockProviders();
  const runners = new Map();
  try {
    for (const [label, directory] of [
      ['before', before],
      ['after', after],
    ]) {
      runners.set(label, await build(directory));
    }
    await functional(runners.get('after'));
    // AB/BA alternation limits timing drift from machine load or JIT warmup.
    // Each block starts with identical empty progress for the target course.
    for (let run = 0; run <= 7; run++)
      for (const position of [1, 6, 11])
        for (const label of run % 2 ? ['after', 'before'] : ['before', 'after'])
          await benchmarkBlock(runners.get(label), label, run, position);
  } finally {
    for (const runner of runners.values()) {
      try {
        for (const fixture of fixtures) await runner.reset(fixture);
      } finally {
        await runner.close();
      }
    }
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  const summary = [];
  for (const label of ['before', 'after'])
    for (const operation of [
      'item-first',
      'item-replay',
      'lesson-first',
      'lesson-replay',
      'final-lesson-first',
      'final-lesson-replay',
    ]) {
      const rows = measurements.filter(
        (r) => r.label === label && r.operation === operation,
      );
      const values = rows.map(({ ms }) => ms).sort((a, b) => a - b);
      summary.push({
        label,
        operation,
        samples: rows.length,
        medianMs: values[Math.floor(values.length / 2)],
        p95Ms: values[Math.ceil(values.length * 0.95) - 1],
        maxMs: values.at(-1),
        sqlMin: Math.min(...rows.map((r) => r.sql)),
        sqlMax: Math.max(...rows.map((r) => r.sql)),
        under2s: rows.filter(({ ms }) => ms < 2000).length,
      });
    }
  mkdirSync(output, { recursive: true });
  writeFileSync(
    join(output, 'results.json'),
    JSON.stringify(
      {
        date: '2026-12-13',
        environment:
          'isolated local PostgreSQL 17; fake Course/Identity HTTP; real JWT guard; learner with 11 enrollments',
        warmupPerOperationAndPosition: 1,
        order:
          'paired AB/BA blocks, alternating build order each run; identical reset state; no concurrent requests during timing',
        checks,
        summary,
        measurements,
        warmups,
      },
      null,
      2,
    ),
  );
  const fields = Object.keys(measurements[0]);
  writeFileSync(
    join(output, 'measurements.csv'),
    [
      fields.join(','),
      ...measurements.map((r) => fields.map((key) => r[key]).join(',')),
    ].join('\n'),
  );
  console.log(JSON.stringify({ checks: checks.length, summary }, null, 2));
  assert(
    [...measurements, ...warmups]
      .filter((r) => r.label === 'after')
      .every((r) => r.ms < 2000),
    'At least one optimized PUT exceeded two seconds',
  );
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
