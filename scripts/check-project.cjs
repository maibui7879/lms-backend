#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');

class Runner {
  constructor(options = {}) {
    this.base =
      options.base || process.env.CHECK_GATEWAY_URL || 'http://127.0.0.1:3000';
    this.fetch = options.fetch || global.fetch;
    this.timeout = options.timeout || 15000;
    this.results = [];
    this.fixtures = {};
    this.sockets = [];
    this.socketEvents = [];
    this.retries = [];
  }

  record(name, status, details = {}) {
    this.results.push({ name, status, ...details });
    console.log(`${status.padEnd(5)} ${name}`);
  }

  async check(name, work) {
    const started = Date.now();
    try {
      const value = await work();
      this.record(name, 'PASS', { durationMs: Date.now() - started });
      return value;
    } catch (error) {
      // Never serialize HTTP bodies, headers, account credentials or tokens.
      this.record(name, 'FAIL', {
        durationMs: Date.now() - started,
        message:
          error.safeMessage ||
          (error.name === 'AssertionError'
            ? 'Response invariant failed'
            : 'Check failed; inspect service logs'),
      });
      throw error;
    }
  }

  async request(method, route, token, body, expected = 200, key) {
    const response = await this.fetch(new URL(route, this.base), {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.timeout),
    }).catch(() => {
      const error = new Error('Network failure');
      error.transportFailure = true;
      error.safeMessage =
        'Gateway connection failed or request timed out; check CHECK_GATEWAY_URL and running services';
      throw error;
    });
    if (![expected].flat().includes(response.status)) {
      const error = new Error('Unexpected HTTP status');
      error.status = response.status;
      error.safeMessage = `${method} ${route.split('?')[0]}: expected ${[expected].flat().join('/')}, received ${response.status}`;
      throw error;
    }
    if (response.status === 204) {
      assert.equal(await response.text(), '');
      return null;
    }
    const json = await response.json().catch(() => null);
    if (response.status < 400) assert.ok(json && typeof json === 'object');
    return json?.data ?? json;
  }

  async api(name, method, route, token, body, expected, key) {
    return this.check(name, async () => {
      try {
        return await this.request(method, route, token, body, expected, key);
      } catch (error) {
        // Retry a mutation only when this scenario supplied a stable idempotency key.
        if (
          !key ||
          (!error.transportFailure &&
            ![500, 502, 503, 504].includes(error.status))
        )
          throw error;
        this.retries.push({
          name,
          method,
          route,
          status: error.status ?? 'NETWORK',
        });
        console.log(`RETRY ${name}: same idempotency key`);
        return this.request(method, route, token, body, expected, key);
      }
    });
  }

  async subscribe(role, token) {
    return this.check(
      `${role}: notification socket authenticated`,
      async () => {
        const { io } = require('socket.io-client');
        const socket = io(`${this.base}/notifications`, {
          auth: { accessToken: token },
          transports: ['websocket'],
          reconnection: false,
          autoConnect: false,
        });
        this.sockets.push(socket);
        socket.on('notification.created', (value) =>
          this.socketEvents.push({ role, data: value.data }),
        );
        await new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('Socket connection timeout')),
            8000,
          );
          socket.once('connect', () => {
            clearTimeout(timer);
            resolve();
          });
          socket.once('connect_error', () => {
            clearTimeout(timer);
            reject(new Error('Socket authentication failed'));
          });
          socket.connect();
        });
      },
    );
  }

  async poll(name, read, accepts, milliseconds = 20000) {
    return this.check(name, async () => {
      const deadline = Date.now() + milliseconds;
      do {
        const value = await read();
        if (accepts(value)) return value;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      } while (Date.now() < deadline);
      const error = new Error('Projection not ready');
      error.safeMessage =
        'Expected asynchronous projection not observed before deadline (check broker, outbox and consumers)';
      throw error;
    });
  }
}

async function scenario(runner, name, work) {
  const previous = runner.results.length;
  try {
    await work();
  } catch {
    if (!runner.results.slice(previous).some((row) => row.status === 'FAIL')) {
      runner.record(name, 'FAIL', { message: 'Scenario invariant failed' });
    }
    runner.record(`${name}: dependent remainder`, 'SKIP', {
      reason: 'Earlier step failed; no further writes in this scenario',
    });
  }
}

function containsCourse(value, courseId) {
  if (!value || typeof value !== 'object') return false;
  if (value.courseId === courseId) return true;
  return Object.values(value).some((entry) => containsCourse(entry, courseId));
}

async function smoke(r) {
  const routes = JSON.parse(
    fs.readFileSync(
      path.join(root, 'apps/api-gateway/src/routing/implemented-routes.json'),
      'utf8',
    ),
  );
  // GET only: never probe POST/DELETE routes with arbitrary data.
  for (const service of [
    'identity',
    'course',
    'learning',
    'quiz',
    'notification',
  ]) {
    const route = routes.find(
      (entry) =>
        entry.service === service &&
        entry.method.toLowerCase() === 'get' &&
        entry.access !== 'PUBLIC' &&
        !entry.path.includes('{'),
    );
    if (!route) {
      r.record(`${service}: anonymous access probe`, 'SKIP', {
        reason: 'No suitable protected GET in route manifest',
      });
      continue;
    }
    await scenario(r, service, () =>
      r.api(
        `${service}: anonymous request denied`,
        'GET',
        route.path,
        undefined,
        undefined,
        401,
      ),
    );
  }
  await scenario(r, 'Gateway invalid bearer', () =>
    r.api(
      'Invalid bearer token denied',
      'GET',
      '/api/v1/notifications',
      'not-a-jwt',
      undefined,
      401,
    ),
  );
}

async function login(r, role) {
  const email = process.env[`CHECK_${role}_EMAIL`];
  const password = process.env[`CHECK_${role}_PASSWORD`];
  const auth = await r.api(
    `${role}: login`,
    'POST',
    '/api/v1/auth/login',
    undefined,
    { email, password },
  );
  assert.ok(auth.accessToken, 'Missing access token');
  const expectedRole = role === 'TEACHER' ? 'INSTRUCTOR' : role;
  assert.equal(auth.user?.role, expectedRole, 'Incorrect test account role');
  r.fixtures[`${role.toLowerCase()}Id`] = auth.user.id;
  return auth.accessToken;
}

async function workflows(r) {
  const roles = ['ADMIN', 'TEACHER', 'STUDENT'];
  if (
    process.env.CHECK_ALLOW_WRITES !== '1' ||
    roles.some(
      (role) =>
        !process.env[`CHECK_${role}_EMAIL`] ||
        !process.env[`CHECK_${role}_PASSWORD`],
    )
  ) {
    r.record('Live write scenarios', 'SKIP', {
      reason:
        'Set CHECK_ALLOW_WRITES=1 and all three test accounts; see scripts/README.md',
    });
    return;
  }
  let admin, teacher, student;
  await scenario(r, 'Authentication', async () => {
    admin = await login(r, 'ADMIN');
    teacher = await login(r, 'TEACHER');
    student = await login(r, 'STUDENT');
  });
  if (!admin || !teacher || !student) return;
  await scenario(r, 'Notification socket authentication', async () => {
    await r.subscribe('ADMIN', admin);
    await r.subscribe('TEACHER', teacher);
    await r.subscribe('STUDENT', student);
  });
  const api = (...args) => r.api(...args);
  await scenario(r, 'Public user profiles', async () => {
    const profile = await api(
      'Student reads instructor public profile',
      'GET',
      `/api/v1/users/${r.fixtures.teacherId}/profile`,
      student,
    );
    await r.check('Public profile hides private account fields', async () => {
      assert.equal(profile.id, r.fixtures.teacherId);
      assert.ok(Object.hasOwn(profile, 'displayName'));
      assert.ok(Object.hasOwn(profile, 'avatarUrl'));
      for (const field of [
        'email',
        'phone',
        'password',
        'passwordHash',
        'refreshToken',
      ])
        assert.ok(!Object.hasOwn(profile, field));
    });
  });
  let course, chapter, lesson, quiz, question, correct, item;
  await scenario(r, 'Teacher authoring and publication', async () => {
    await api(
      'Student cannot create a course',
      'POST',
      '/api/v1/courses',
      student,
      {
        title: 'Denied test',
        description: 'Valid payload for authorization test',
      },
      403,
    );
    course = await api(
      'Teacher creates draft',
      'POST',
      '/api/v1/courses',
      teacher,
      {
        title: `test automated ${new Date().toISOString()}`,
        description: 'Disposable automated workflow fixture',
      },
      201,
    );
    r.fixtures.courseId = course.id;
    await api(
      'Student cannot read private authoring detail',
      'GET',
      `/api/v1/instructor/courses/${course.id}`,
      student,
      undefined,
      403,
    );
    chapter = await api(
      'Create chapter',
      'POST',
      `/api/v1/courses/${course.id}/chapters`,
      teacher,
      { title: 'Test chapter' },
      201,
    );
    lesson = await api(
      'Create lesson',
      'POST',
      `/api/v1/chapters/${chapter.id}/lessons`,
      teacher,
      { title: 'Test lesson' },
      201,
    );
    quiz = await api(
      'Create graded lesson quiz',
      'POST',
      '/api/v1/quizzes',
      teacher,
      {
        courseId: course.id,
        chapterId: chapter.id,
        lessonId: lesson.id,
        placement: 'LESSON',
        title: 'Automated quiz',
        policy: {
          quizType: 'GRADED',
          durationSeconds: 600,
          passingScorePercent: 80,
          maxAttempts: 2,
          requiredForCompletion: true,
          shuffleQuestions: false,
          shuffleChoices: false,
          reviewPolicy: 'AFTER_SUBMISSION',
        },
      },
      201,
    );
    r.fixtures.quizId = quiz.id;
    correct = randomUUID();
    question = await api(
      'Add question',
      'POST',
      `/api/v1/quizzes/${quiz.id}/questions`,
      teacher,
      {
        type: 'SINGLE_CHOICE',
        skillIds: [],
        prompt: '1 + 1 = ?',
        choices: [
          { id: correct, text: '2' },
          { id: randomUUID(), text: '3' },
        ],
        points: 10,
        correctChoiceIds: [correct],
        explanation: '1 + 1 = 2',
      },
      201,
    );
    item = await api(
      'Attach quiz to lesson',
      'POST',
      `/api/v1/lessons/${lesson.id}/items`,
      teacher,
      {
        type: 'QUIZ',
        title: 'Test Quiz',
        required: true,
        quizId: quiz.id,
        assessmentVersion: quiz.assessmentVersion,
      },
      201,
    );
    await api(
      'Publish quiz',
      'POST',
      `/api/v1/quizzes/${quiz.id}/publish`,
      teacher,
      { expectedVersion: quiz.version },
    );
    let detail = await api(
      'Read authoring detail',
      'GET',
      `/api/v1/instructor/courses/${course.id}`,
      teacher,
    );
    await api(
      'Configure completion policy',
      'PUT',
      `/api/v1/courses/${course.id}/completion-policy`,
      teacher,
      {
        expectedVersion: detail.version,
        sequence: 'FREE',
        certificateEnabled: process.env.CHECK_EXTENDED_NOTIFICATIONS === '1',
        requiredAssessments: [
          {
            quizId: quiz.id,
            assessmentVersion: quiz.assessmentVersion,
            passingScorePercent: 80,
          },
        ],
        chapterPolicies: [],
      },
    );
    detail = await api(
      'Refresh course version',
      'GET',
      `/api/v1/instructor/courses/${course.id}`,
      teacher,
    );
    const submitted = await api(
      'Submit course for review',
      'POST',
      `/api/v1/courses/${course.id}/submit-review`,
      teacher,
      { expectedVersion: detail.version },
    );
    await scenario(r, 'Administrator submission notification', () =>
      r.poll(
        'Admin receives newly submitted course',
        () => r.request('GET', '/api/v1/notifications?limit=100', admin),
        (value) =>
          value.items.some(
            (row) =>
              row.courseId === course.id && row.type === 'COURSE_SUBMITTED',
          ),
      ),
    );
    await api(
      'Student cannot approve',
      'POST',
      `/api/v1/admin/courses/${course.id}/review`,
      student,
      { decision: 'APPROVE', expectedVersion: submitted.version },
      403,
    );
    await api(
      'Admin approves course',
      'POST',
      `/api/v1/admin/courses/${course.id}/review`,
      admin,
      { decision: 'APPROVE', expectedVersion: submitted.version },
    );
    r.fixtures.published = true;
  });
  if (!r.fixtures.published) return;
  await scenario(r, 'Student enrollment and quiz attempt', async () => {
    await api(
      'Quiz inaccessible before enrollment',
      'GET',
      `/api/v1/quizzes/${quiz.id}`,
      student,
      undefined,
      403,
    );
    await api(
      'Enroll student',
      'POST',
      `/api/v1/courses/${course.id}/enrollments`,
      student,
      undefined,
      201,
    );
    const outline = await api(
      'Read enrolled outline',
      'GET',
      `/api/v1/courses/${course.id}/outline`,
      student,
    );
    await r.check('Snapshot versions agree', async () => {
      const found = JSON.stringify(outline).includes(item.id);
      assert.ok(found);
      const scan = (node) => {
        if (!node || typeof node !== 'object') return;
        if (node.id === item.id)
          assert.equal(node.contentVersion, outline.contentVersion);
        Object.values(node).forEach(scan);
      };
      scan(outline);
    });
    await api(
      'Learning chapter access',
      'GET',
      `/api/v1/learning/courses/${course.id}/chapters/access`,
      student,
    );
    await api(
      'Quiz detail after enrollment',
      'GET',
      `/api/v1/quizzes/${quiz.id}`,
      student,
    );
    const start = await api(
      'Start quiz attempt',
      'POST',
      `/api/v1/quizzes/${quiz.id}/attempts`,
      student,
      {},
      201,
      randomUUID(),
    );
    r.fixtures.attemptId = start.attemptId;
    await r.check('Student response has no answer keys', async () => {
      const scan = (node) => {
        if (!node || typeof node !== 'object') return;
        assert.ok(!Object.hasOwn(node, 'correctChoiceIds'));
        assert.ok(!Object.hasOwn(node, 'explanation'));
        Object.values(node).forEach(scan);
      };
      scan(start.questions);
    });
    await api(
      'Student cannot read authoring answers',
      'GET',
      `/api/v1/quizzes/${quiz.id}/questions`,
      student,
      undefined,
      403,
    );
    await api(
      'Review unavailable before submission',
      'GET',
      `/api/v1/attempts/${start.attemptId}/review`,
      student,
      undefined,
      403,
    );
    const saved = await api(
      'Save answer',
      'PUT',
      `/api/v1/attempts/${start.attemptId}/answers`,
      student,
      {
        expectedRevision: start.revision,
        answers: [{ questionId: question.id, selectedChoiceIds: [correct] }],
      },
    );
    const resumed = await api(
      'Resume existing attempt',
      'POST',
      `/api/v1/quizzes/${quiz.id}/attempts`,
      student,
      {},
      201,
      randomUUID(),
    );
    await r.check('Resume preserves answers and attempt ID', async () => {
      assert.equal(resumed.attemptId, start.attemptId);
      assert.equal(resumed.revision, saved.revision);
      assert.ok(
        resumed.answers.some(
          (answer) =>
            answer.questionId === question.id &&
            answer.selectedChoiceIds.includes(correct),
        ),
      );
    });
    await api(
      'Reject stale answer revision',
      'PUT',
      `/api/v1/attempts/${start.attemptId}/answers`,
      student,
      { expectedRevision: start.revision, answers: [] },
      409,
    );
    const key = randomUUID();
    const result = await api(
      'Submit and grade server-side',
      'POST',
      `/api/v1/attempts/${start.attemptId}/submit`,
      student,
      { expectedRevision: saved.revision },
      200,
      key,
    );
    const replay = await api(
      'Idempotent submit replay',
      'POST',
      `/api/v1/attempts/${start.attemptId}/submit`,
      student,
      { expectedRevision: saved.revision },
      200,
      key,
    );
    await r.check('Correct grade and identical replay', async () => {
      assert.equal(result.score, 10);
      assert.equal(result.passed, true);
      assert.deepEqual(replay, result);
    });
    await api(
      'Read result',
      'GET',
      `/api/v1/attempts/${start.attemptId}/result`,
      student,
    );
    await api(
      'Read answer review',
      'GET',
      `/api/v1/attempts/${start.attemptId}/review`,
      student,
    );
    await api('Attempt history', 'GET', '/api/v1/attempts/me', student);
    await api(
      'Teacher quiz statistics',
      'GET',
      `/api/v1/quizzes/${quiz.id}/statistics`,
      teacher,
    );
    await api(
      'Student denied teacher statistics',
      'GET',
      `/api/v1/quizzes/${quiz.id}/statistics`,
      student,
      undefined,
      403,
    );
    await scenario(r, 'RabbitMQ projection', () =>
      r.poll(
        'Quiz result reaches Learning',
        () =>
          r.request(
            'GET',
            `/api/v1/learning/attempts/${start.attemptId}/sync`,
            student,
          ),
        (value) => value.status === 'SYNCED',
      ),
    );
    await api(
      'Read learning progress',
      'GET',
      `/api/v1/learning/courses/${course.id}/progress`,
      student,
    );
  });
  await scenario(r, 'Notifications', async () => {
    await api(
      'Teacher unread count',
      'GET',
      '/api/v1/notifications/unread-count',
      teacher,
    );
    await r.poll(
      'Teacher receives course notification',
      () => r.request('GET', '/api/v1/notifications?limit=100', teacher),
      (value) => containsCourse(value, course.id),
    );
    await api(
      'Student notification filter',
      'GET',
      '/api/v1/notifications?unreadOnly=true',
      student,
    );
    const inbox = await r.poll(
      'Student receives enrollment and grading notices',
      () => r.request('GET', '/api/v1/notifications?limit=100', student),
      (value) =>
        ['ENROLLMENT_SUCCEEDED', 'QUIZ_GRADED'].every((type) =>
          value.items.some(
            (row) => row.courseId === course.id && row.type === type,
          ),
        ),
    );
    const notice = inbox.items.find(
      (row) => row.courseId === course.id && row.type === 'QUIZ_GRADED',
    );
    await api(
      'Another user cannot mark student notice read',
      'PUT',
      `/api/v1/notifications/${notice.id}/read`,
      teacher,
      undefined,
      404,
    );
    await api(
      'Student marks own notice read',
      'PUT',
      `/api/v1/notifications/${notice.id}/read`,
      student,
    );
    await r.poll(
      'Socket pushes course and quiz notices to correct users',
      async () => r.socketEvents,
      (events) =>
        [
          ['ADMIN', 'COURSE_SUBMITTED'],
          ['TEACHER', 'COURSE_APPROVED'],
          ['STUDENT', 'QUIZ_GRADED'],
        ].every(([role, type]) =>
          events.some(
            (row) =>
              row.role === role &&
              row.data?.courseId === course.id &&
              row.data?.type === type,
          ),
        ),
    );
    await r.check(
      'Student grading notice is not broadcast to teacher or admin sockets',
      async () => {
        assert.ok(
          !r.socketEvents.some(
            (row) => row.role !== 'STUDENT' && row.data?.id === notice.id,
          ),
        );
      },
    );
  });
  if (process.env.CHECK_EXTENDED_NOTIFICATIONS === '1') {
    await extendedNotifications(r, { admin, teacher, student, course, lesson });
  }
}

async function extendedNotifications(
  r,
  { admin, teacher, student, course, lesson },
) {
  const notices = (token, types, resourceId) =>
    r.poll(
      `Inbox contains ${types.join(', ')}`,
      () => r.request('GET', '/api/v1/notifications?limit=100', token),
      (value) =>
        types.every((type) =>
          value.items.some(
            (row) =>
              row.type === type &&
              (!resourceId || row.resourceId === resourceId),
          ),
        ),
    );
  await scenario(r, 'Discussion notifications', async () => {
    const root = await r.api(
      'Student asks course discussion',
      'POST',
      `/api/v1/courses/${course.id}/discussions`,
      student,
      { body: 'Automated notification question' },
      201,
    );
    await notices(teacher, ['DISCUSSION_CREATED'], root.id);
    const reply = await r.api(
      'Teacher replies to student discussion',
      'POST',
      `/api/v1/courses/${course.id}/discussions`,
      teacher,
      { parentId: root.id, body: 'Automated teacher answer' },
      201,
    );
    await notices(student, ['DISCUSSION_REPLIED'], reply.id);
  });
  await scenario(r, 'Completion and certificate notifications', async () => {
    const outline = await r.request(
      'GET',
      `/api/v1/courses/${course.id}/outline`,
      student,
    );
    await r.api(
      'Complete lesson with graded Quiz',
      'PUT',
      `/api/v1/learning/lessons/${lesson.id}/completion`,
      student,
      { completed: true, contentVersion: outline.contentVersion },
    );
    await notices(student, ['COURSE_COMPLETED']);
    const key = randomUUID();
    const certificate = await r.api(
      'Issue course certificate',
      'POST',
      `/api/v1/learning/courses/${course.id}/certificate`,
      student,
      {},
      201,
      key,
    );
    r.fixtures.certificateId = certificate.id;
    await r.check('Download certificate PDF through Gateway', async () => {
      const response = await r.fetch(
        new URL(
          `/api/v1/learning/me/certificates/${certificate.id}/download`,
          r.base,
        ),
        {
          headers: { Authorization: `Bearer ${student}` },
          signal: AbortSignal.timeout(r.timeout),
        },
      );
      assert.equal(response.status, 200);
      assert.match(
        response.headers.get('content-type') ?? '',
        /application\/pdf/,
      );
      const pdf = Buffer.from(await response.arrayBuffer());
      assert.ok(pdf.length > 1000);
      assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    });
    const verified = await r.api(
      'Public certificate verification before revocation',
      'GET',
      `/api/v1/certificates/verify/${certificate.verificationCode}`,
    );
    await r.check('Issued certificate is valid', async () =>
      assert.equal(verified.valid, true),
    );
    await r.api(
      'Replay certificate issuance',
      'POST',
      `/api/v1/learning/courses/${course.id}/certificate`,
      student,
      {},
      201,
      key,
    );
    await notices(student, ['CERTIFICATE_ISSUED'], certificate.id);
    await r.api(
      'Admin revokes test certificate',
      'PUT',
      `/api/v1/admin/certificates/${certificate.id}/revocation`,
      admin,
      { reason: 'Disposable notification test certificate' },
    );
    await notices(student, ['CERTIFICATE_REVOKED'], certificate.id);
    const revoked = await r.api(
      'Public certificate verification after revocation',
      'GET',
      `/api/v1/certificates/verify/${certificate.verificationCode}`,
    );
    await r.check('Revoked certificate is invalid', async () =>
      assert.equal(revoked.valid, false),
    );
  });
  await scenario(r, 'Identity role notifications', async () => {
    const application = await r.api(
      'Student applies for instructor',
      'POST',
      '/api/v1/users/me/role-requests',
      student,
      { reason: 'Disposable notification workflow fixture' },
      201,
    );
    await notices(admin, ['INSTRUCTOR_REQUESTED'], application.id);
    await r.api(
      'Admin rejects test instructor application',
      'PATCH',
      `/api/v1/admin/users/role-requests/${application.id}/review`,
      admin,
      { decision: 'REJECTED', reviewNote: 'Automated rejection case' },
    );
    await notices(student, ['INSTRUCTOR_REJECTED'], application.id);
    const second = await r.api(
      'Student reapplies',
      'POST',
      '/api/v1/users/me/role-requests',
      student,
      { reason: 'Disposable approval workflow fixture' },
      201,
    );
    await r.api(
      'Admin approves instructor application',
      'PATCH',
      `/api/v1/admin/users/role-requests/${second.id}/review`,
      admin,
      { decision: 'APPROVED', reviewNote: 'Automated approval case' },
    );
    const upgraded = await r.api(
      'Upgraded test instructor logs in',
      'POST',
      '/api/v1/auth/login',
      undefined,
      {
        email: process.env.CHECK_STUDENT_EMAIL,
        password: process.env.CHECK_STUDENT_PASSWORD,
      },
    );
    const target = await r.api(
      'Read own version before restoring test role',
      'GET',
      '/api/v1/users/me',
      upgraded.accessToken,
    );
    assert.ok(target?.version);
    await r.api(
      'Restore test account to student role',
      'PATCH',
      `/api/v1/admin/users/${target.id}/role`,
      admin,
      {
        expectedVersion: target.version,
        role: 'STUDENT',
        reason: 'Restore disposable test fixture role',
      },
    );
    student = await login(r, 'STUDENT');
    await notices(student, ['INSTRUCTOR_APPROVED'], second.id);
    await notices(student, ['ROLE_CHANGED'], target.id);
  });
}

async function testSuites(r) {
  for (const script of ['build', 'test', 'test:e2e']) {
    await scenario(r, `Repository ${script}`, () =>
      r.check(
        `Repository ${script}`,
        () =>
          new Promise((resolve, reject) => {
            const args =
              script === 'test:e2e'
                ? [
                    'run',
                    script,
                    '--workspaces',
                    '--if-present',
                    '--',
                    '--runInBand',
                  ]
                : script === 'test'
                  ? ['run', 'test', '--workspaces', '--if-present']
                  : ['run', script];
            const child =
              process.platform === 'win32'
                ? spawn(
                    process.env.ComSpec || 'cmd.exe',
                    ['/d', '/s', '/c', `npm ${args.join(' ')}`],
                    {
                      cwd: root,
                      stdio: 'inherit',
                      env: { ...process.env, CI: '1' },
                    },
                  )
                : spawn('npm', args, {
                    cwd: root,
                    stdio: 'inherit',
                    env: { ...process.env, CI: '1' },
                  });
            child.on('error', reject);
            child.on('close', (code) =>
              code === 0 ? resolve() : reject(new Error('Suite failed')),
            );
          }),
      ),
    );
  }
}

async function main() {
  const flags = new Set(process.argv.slice(2));
  if (flags.has('--help')) {
    console.log(
      'node scripts/check-project.cjs [--suites] [--suites-only]\nSee scripts/README.md for test accounts, write opt-in and scope.',
    );
    return;
  }
  const r = new Runner();
  if (flags.has('--suites') || flags.has('--suites-only')) await testSuites(r);
  if (!flags.has('--suites-only')) {
    await smoke(r);
    try {
      await workflows(r);
    } finally {
      for (const socket of r.sockets) socket.disconnect();
    }
  }
  const counts = Object.fromEntries(
    ['PASS', 'FAIL', 'SKIP'].map((status) => [
      status,
      r.results.filter((row) => row.status === status).length,
    ]),
  );
  const report = {
    createdAt: new Date().toISOString(),
    counts,
    complete: !counts.FAIL && !counts.SKIP,
    fixtures: r.fixtures,
    retries: r.retries,
    results: r.results,
    limitations: [
      'Not an exhaustive proof of bug absence',
      'No real email/OTP/OAuth or broker fault injection; certificate lifecycle requires extended notification opt-in',
      'Live fixtures retained; no automatic deletion or direct DB mutation',
    ],
  };
  const directory = path.join(root, '.cache', 'project-check');
  fs.mkdirSync(directory, { recursive: true });
  const destination = path.join(directory, `${Date.now()}.json`);
  fs.writeFileSync(destination, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`\nPASS=${counts.PASS} FAIL=${counts.FAIL} SKIP=${counts.SKIP}`);
  console.log(`Report: ${destination}`);
  // Missing prerequisites must never look like a complete successful run.
  process.exitCode = counts.FAIL ? 1 : counts.SKIP ? 2 : 0;
}

module.exports = { Runner, containsCourse, scenario };
if (require.main === module)
  main().catch(() => {
    console.error('Runner failed unexpectedly');
    process.exitCode = 1;
  });
