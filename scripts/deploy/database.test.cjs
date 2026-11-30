const { test } = require('node:test');
const assert = require('node:assert/strict');
const { backupEnvironment } = require('./database.cjs');

test('creates pg_dump environment without shell interpolation or leaking URI fields', () => {
  const output = backupEnvironment(
    'postgresql://test:p%40ss%24word@db.example:6543/app?sslmode=verify-full',
  );
  assert.match(output, /^PGHOST=db.example$/m);
  assert.match(output, /^PGPASSWORD=p@ss\$word$/m);
  assert.match(output, /^PGDATABASE=app$/m);
  assert.match(output, /^PGPORT=6543$/m);
  assert.match(output, /^PGSSLMODE=verify-full$/m);
});

test('rejects environment-line injection and invalid database addresses', () => {
  assert.throws(() =>
    backupEnvironment('postgresql://test:p%0AINJECT=x@db.example/app'),
  );
  assert.throws(() => backupEnvironment('https://user:pass@db.example/app'));
  assert.throws(() => backupEnvironment('postgresql://db.example/'));
});

test('local and remote database defaults select appropriate TLS', () => {
  assert.match(
    backupEnvironment('postgres://user:p@[::1]/app'),
    /^PGHOST=::1$/m,
  );
  assert.match(
    backupEnvironment('postgres://user:p@[::1]/app'),
    /^PGSSLMODE=disable$/m,
  );
  assert.match(
    backupEnvironment('postgres://user:p@localhost/app'),
    /^PGSSLMODE=disable$/m,
  );
  assert.match(
    backupEnvironment('postgres://user:p@db.example/app'),
    /^PGSSLMODE=require$/m,
  );
});
