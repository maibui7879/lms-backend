const { test } = require('node:test');
const assert = require('node:assert/strict');
const { smoke } = require('./smoke.cjs');

const paths = Object.fromEntries(
  [
    '/api/v1/auth/login',
    '/api/v1/courses',
    '/api/v1/attempts/me',
    '/api/v1/learning/me/certificates',
    '/api/v1/notifications',
  ].map((p) => [p, {}]),
);
function healthy(url) {
  if (url.pathname === '/health') return Response.json({ status: 'ok' });
  if (url.pathname === '/docs-json') return Response.json({ paths });
  if (url.pathname === '/api/v1/courses')
    return Response.json({ data: { items: [] } });
  if (url.pathname === '/socket.io/')
    return new Response('0{"sid":"deployment-test"}');
  return Response.json({}, { status: 401 });
}
const quiet = { output: () => {}, wait: async () => {} };

test('probes all services and socket without writes or user credentials', async () => {
  const calls = [];
  await smoke({
    ...quiet,
    fetch: async (url, options) => {
      assert.ok(!options.method || options.method === 'GET');
      assert.ok(!options.body);
      calls.push(url.pathname);
      return healthy(url);
    },
  });
  assert.ok(calls.includes('/api/v1/learning/me/certificates'));
  assert.ok(calls.includes('/api/v1/instructor/courses'));
});
test('retries infrastructure failures and then fails closed', async () => {
  let calls = 0;
  await assert.rejects(
    smoke({
      ...quiet,
      fetch: async () => {
        calls++;
        throw Error('sensitive upstream text');
      },
    }),
  );
  assert.equal(calls, 3);
});
test('does not retry incorrect business status', async () => {
  let calls = 0;
  await assert.rejects(
    smoke({
      ...quiet,
      fetch: async () => {
        calls++;
        return new Response(null, { status: 403 });
      },
    }),
  );
  assert.equal(calls, 1);
});
test('rejects missing service routes and malformed socket handshakes', async () => {
  await assert.rejects(
    smoke({
      ...quiet,
      fetch: async (url) =>
        url.pathname === '/docs-json'
          ? Response.json({ paths: {} })
          : healthy(url),
    }),
  );
  await assert.rejects(
    smoke({
      ...quiet,
      fetch: async (url) =>
        url.pathname === '/socket.io/'
          ? new Response('upstream failure')
          : healthy(url),
    }),
  );
});
test('recovers from a transient 503 for an idempotent read', async () => {
  let first = true;
  await smoke({
    ...quiet,
    fetch: async (url) => {
      if (first) {
        first = false;
        return new Response(null, { status: 503 });
      }
      return healthy(url);
    },
  });
});
