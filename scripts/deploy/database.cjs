'use strict';

const fs = require('node:fs');
const path = require('node:path');

const services = ['identity', 'course', 'quiz', 'learning', 'notification'];

function backupEnvironment(databaseUrl) {
  const url = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(url.protocol))
    throw new Error('Unsupported database protocol');
  const values = {
    PGHOST: url.hostname.replace(/^\[|\]$/g, ''),
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGSSLMODE:
      url.searchParams.get('sslmode') ||
      (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
        ? 'disable'
        : 'require'),
    PGCONNECT_TIMEOUT: '15',
  };
  if (!values.PGHOST || !values.PGDATABASE || !values.PGUSER)
    throw new Error('Incomplete database address');
  if (Object.values(values).some((value) => /[\r\n\0]/.test(value)))
    throw new Error('Invalid database connection field');
  return (
    Object.entries(values)
      .map(([name, value]) => `${name}=${value}`)
      .join('\n') + '\n'
  );
}

async function main(args) {
  const [mode, service] = args;
  if (
    !services.includes(service) ||
    !['plan', 'backup-env', 'migrate'].includes(mode)
  )
    throw new Error('Invalid deployment database operation');
  if (mode === 'backup-env') {
    fs.writeFileSync(
      `/backup/${service}.pg.env`,
      backupEnvironment(process.env.DATABASE_URL),
      { mode: 0o600, flag: 'wx' },
    );
    return;
  }
  // Runtime image paths are fixed, never derived from incoming paths or user input.
  const imported = require(
    path.join(
      '/app/services',
      `${service}-service/dist/database/data-source.js`,
    ),
  );
  const source = imported.default;
  source.setOptions({
    logging: false,
    synchronize: false,
    migrationsRun: false,
  });
  await source.initialize();
  try {
    if (service === 'notification' && mode === 'migrate')
      await source.query('CREATE SCHEMA IF NOT EXISTS notification');
    if (mode === 'plan') {
      process.exitCode = (await source.showMigrations()) ? 10 : 0;
    } else {
      const applied = await source.runMigrations({ transaction: 'all' });
      console.log(`${service}: applied ${applied.length} migrations`);
    }
  } finally {
    await source.destroy();
  }
}

module.exports = { backupEnvironment };
if (require.main === module)
  main(process.argv.slice(2)).catch(() => {
    console.error(
      'Deployment database operation failed; inspect configuration and private server logs.',
    );
    process.exitCode = 1;
  });
