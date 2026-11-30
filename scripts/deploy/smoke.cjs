'use strict';

const assert = require('node:assert/strict');

async function smoke(options = {}) {
  const base =
    options.base || process.env.DEPLOY_SMOKE_URL || 'http://127.0.0.1:3000';
  const fetcher = options.fetch || fetch;
  const output = options.output || console.log;
  const wait =
    options.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  async function get(label, route, expected = 200, headers = {}) {
    let response;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        response = await fetcher(new URL(route, base), {
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
        });
        if (response.status < 500) break;
      } catch {
        response = null;
      }
      if (attempt < 2) await wait(1000);
    }
    if (!response || response.status !== expected)
      throw new Error(
        `${label}: expected ${expected}, got ${response?.status ?? 'network failure'}`,
      );
    output(`PASS ${label}`);
    return response;
  }
  await get('Gateway health', '/health');
  const document = await (await get('Swagger document', '/docs-json')).json();
  for (const route of [
    '/api/v1/auth/login',
    '/api/v1/courses',
    '/api/v1/attempts/me',
    '/api/v1/learning/me/certificates',
    '/api/v1/notifications',
  ])
    assert.ok(
      document.paths?.[route],
      'Swagger is missing an implemented service route',
    );
  const catalog = await (
    await get('Public course catalog', '/api/v1/courses?limit=1')
  ).json();
  assert.ok(
    Array.isArray(catalog.data?.items),
    'Invalid course catalog envelope',
  );
  for (const [name, route] of Object.entries({
    Identity: '/api/v1/users/me',
    Course: '/api/v1/instructor/courses',
    Quiz: '/api/v1/attempts/me',
    Learning: '/api/v1/learning/me/certificates',
    Notification: '/api/v1/notifications',
  }))
    await get(`${name} anonymous access denied`, route, 401);
  await get('Invalid bearer denied', '/api/v1/notifications', 401, {
    Authorization: 'Bearer invalid-deployment-probe',
  });
  const handshake = await (
    await get(
      'Notification socket transport',
      '/socket.io/?EIO=4&transport=polling',
    )
  ).text();
  assert.ok(handshake.startsWith('0{'), 'Invalid Socket.IO handshake');
  const open = JSON.parse(handshake.slice(1));
  assert.equal(typeof open.sid, 'string');
  assert.ok(open.sid.length > 0);
  output(
    'Deployment smoke checks passed (read-only; no authenticated business workflow).',
  );
}

module.exports = { smoke };
if (require.main === module)
  smoke().catch(() => {
    console.error(
      'Deployment smoke check failed; inspect private server logs.',
    );
    process.exitCode = 1;
  });
