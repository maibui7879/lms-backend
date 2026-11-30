const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Runner, containsCourse, scenario } = require('./check-project.cjs');

test('accepts an empty 204 response without requiring a JSON envelope', async () => {
  const r = new Runner({
    fetch: async () => new Response(null, { status: 204 }),
  });
  assert.equal(
    await r.request('DELETE', '/review', undefined, undefined, 204),
    null,
  );
});

test('retries a timed-out mutation once with the same idempotency key, never a business conflict', async () => {
  let calls = 0;
  const r = new Runner({
    fetch: async (_url, options) => {
      assert.equal(options.headers['Idempotency-Key'], 'stable');
      return Response.json({ data: {} }, { status: ++calls === 1 ? 504 : 201 });
    },
  });
  await r.api(
    'idempotent start',
    'POST',
    '/attempts',
    undefined,
    {},
    201,
    'stable',
  );
  assert.equal(calls, 2);
  assert.equal(r.retries.length, 1);
  calls = 0;
  r.fetch = async () => {
    calls++;
    return Response.json({}, { status: 409 });
  };
  await assert.rejects(
    r.api('conflict', 'POST', '/attempts', undefined, {}, 201, 'stable'),
  );
  assert.equal(calls, 1);
});

test('unwraps data envelope and sends bearer + idempotency key', async () => {
  const r = new Runner({
    fetch: async (url, options) => {
      assert.equal(url.pathname, '/test');
      assert.equal(options.headers.Authorization, 'Bearer secret-token');
      assert.equal(options.headers['Idempotency-Key'], 'key');
      return Response.json({ data: { id: 'fixture' } }, { status: 201 });
    },
  });
  assert.deepEqual(
    await r.request('POST', '/test', 'secret-token', {}, 201, 'key'),
    { id: 'fixture' },
  );
});

test('failed response does not leak password, token or upstream body', async () => {
  const r = new Runner({
    fetch: async () =>
      Response.json(
        { password: 'secret-password', token: 'secret-token' },
        { status: 500 },
      ),
  });
  await scenario(r, 'login', () =>
    r.api('login', 'POST', '/auth/login', 'secret-token', {
      password: 'secret-password',
    }),
  );
  assert.equal(r.results[0].status, 'FAIL');
  assert.equal(r.results[1].status, 'SKIP');
  assert.ok(!JSON.stringify(r.results).includes('secret-'));
});

test('expected business errors are successful checks', async () => {
  const r = new Runner({
    fetch: async () => Response.json({ error: {} }, { status: 409 }),
  });
  await r.api('conflict', 'PUT', '/item', undefined, {}, 409);
  assert.equal(r.results[0].status, 'PASS');
});

test('a success response without JSON cannot pass', async () => {
  const r = new Runner({
    fetch: async () => new Response('HTML proxy page', { status: 200 }),
  });
  await assert.rejects(r.request('GET', '/item'));
});

test('notification matching requires an actual courseId field', () => {
  assert.equal(containsCourse({ items: [{ courseId: 'c' }] }, 'c'), true);
  assert.equal(containsCourse({ items: [{ message: 'c' }] }, 'c'), false);
});

test('poll reports missing projection instead of silently passing', async () => {
  const r = new Runner();
  await assert.rejects(
    r.poll(
      'sync',
      async () => ({ status: 'PENDING' }),
      (value) => value.status === 'SYNCED',
      1,
    ),
  );
  assert.equal(r.results[0].status, 'FAIL');
});
