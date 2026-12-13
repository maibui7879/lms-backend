// Read-only benchmark. Load only compiled Learning classes and GET controllers.
require('reflect-metadata');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');

async function build(label) {
  const root = process.env.ADP_BENCH_BUILD_ROOT || __dirname;
  const cls = (file, key) => require(path.join(root, label, `${file}.js`))[key];
  const Database = cls('database/learning-database', 'LearningDatabase');
  const source = cls(
    'database/learning-database',
    'createLearningDataSource',
  )(process.env.DATABASE_URL);
  source.setOptions({ installExtensions: false });
  await source.initialize();
  const database = new Database();
  database.connection = Promise.resolve(source);
  const metrics = {
    queries: 0,
    structures: 0,
    active: 0,
    peak: 0,
    quizCalls: 0,
    enrollmentMs: 0,
    structureTotalMs: 0,
    structureMaxMs: 0,
    snapshotMs: 0,
  };
  const readSnapshot = database.readSnapshot.bind(database);
  database.readSnapshot = async (...args) => {
    const start = performance.now();
    try {
      return await readSnapshot(...args);
    } finally {
      metrics.snapshotMs += Math.round(performance.now() - start);
    }
  };
  source.logger = {
    logQuery: (sql) => {
      if (
        !/^\s*(SELECT\b|SHOW\b|START TRANSACTION\s*$|COMMIT\s*$|ROLLBACK\s*$|SET TRANSACTION ISOLATION LEVEL (READ COMMITTED|REPEATABLE READ)\s*$)/i.test(
          sql,
        )
      )
        throw Error('Benchmark blocked SQL mutation');
      metrics.queries++;
    },
    logQueryError() {},
    logQuerySlow() {},
    logSchemaBuild() {},
    logMigration() {},
    log() {},
  };
  const Course = cls('integrations/course.client', 'CourseClient');
  const course = new Course();
  const get = course.get.bind(course);
  course.get = async (path, ...args) => {
    const start = performance.now();
    try {
      return await get(path, ...args);
    } finally {
      if (path.startsWith('/api/v1/enrollments/me'))
        metrics.enrollmentMs += Math.round(performance.now() - start);
    }
  };
  const structure = course.structure.bind(course);
  course.structure = async (...args) => {
    metrics.structures++;
    metrics.peak = Math.max(metrics.peak, ++metrics.active);
    const started = performance.now();
    try {
      return await structure(...args);
    } finally {
      metrics.active--;
      const elapsed = Math.round(performance.now() - started);
      metrics.structureTotalMs += elapsed;
      metrics.structureMaxMs = Math.max(metrics.structureMaxMs, elapsed);
    }
  };
  const repo = (file, key) => new (cls(file, key))(database);
  const attempts = repo(
    'modules/progress-sync/repositories/assessment-attempts.repository',
    'AssessmentAttemptsRepository',
  );
  const progress = new (cls(
    'modules/progress/progress.service',
    'ProgressService',
  ))(
    course,
    repo(
      'modules/progress/repositories/item-completions.repository',
      'ItemCompletionsRepository',
    ),
    attempts,
    repo(
      'modules/progress/repositories/lesson-completions.repository',
      'LessonCompletionsRepository',
    ),
    repo(
      'modules/progress/repositories/learning-resume.repository',
      'LearningResumeRepository',
    ),
    repo(
      'modules/progress/repositories/course-item-migrations.repository',
      'CourseItemMigrationsRepository',
    ),
    database,
  );
  const mastery = new (cls(
    'modules/mastery/mastery.service',
    'MasteryService',
  ))(
    course,
    repo(
      'modules/mastery/repositories/mastery-results.repository',
      'MasteryResultsRepository',
    ),
    new (cls('modules/mastery/mastery-calculator', 'MasteryCalculator'))(),
    attempts,
  );
  const quiz = new (cls('integrations/quiz.client', 'QuizClient'))();
  const recommendationContext = quiz.recommendationContext.bind(quiz);
  quiz.recommendationContext = (...args) => {
    metrics.quizCalls++;
    return recommendationContext(...args);
  };
  const Service = cls(
    'modules/recommendations/recommendations.service',
    'RecommendationsService',
  );
  const service = new Service(
    course,
    mastery,
    progress,
    quiz,
    repo(
      'modules/recommendations/repositories/skill-prerequisites.repository',
      'SkillPrerequisitesRepository',
    ),
    database,
  );
  let pending;
  const list = service.list.bind(service);
  service.list = (...args) => {
    pending = list(...args).then(
      (data) => ({ status: 200, data }),
      (e) => ({
        status: e.getStatus?.() || 500,
        code: e.getResponse?.()?.code || e.name,
        message: e.getResponse?.()?.message || e.message,
        failure: e,
      }),
    );
    return pending.then((r) => {
      if (r.status === 200) return r.data;
      throw r.failure;
    });
  };
  class BenchmarkModule {}
  Module({
    controllers: [
      cls(
        'modules/recommendations/recommendations.controller',
        'RecommendationsController',
      ),
    ],
    providers: [
      { provide: Service, useValue: service },
      cls('integrations/identity.client', 'IdentityClient'),
    ],
  })(BenchmarkModule);
  const app = await NestFactory.create(BenchmarkModule, { logger: false });
  app.use(cls('common/request-context', 'requestContext'));
  app.use((req, res, next) =>
    req.method === 'GET' ? next() : res.status(405).end(),
  );
  await app.listen(0, '127.0.0.1');
  return {
    app,
    course,
    metrics,
    origin: await app.getUrl(),
    pending: () => pending,
    async close() {
      await app.close();
      await database.onApplicationShutdown();
    },
  };
}

async function main({ token, runs = 10, expectedEnrollments = 11 }) {
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  const context = {
    authorization: `Bearer ${token}`,
    userId: claims.sub,
    requestId: 'adp-bench-' + randomUUID(),
  };
  const runners = new Map();
  let reference;
  try {
    for (const label of ['before', 'after'])
      runners.set(label, await build(label));
    let count = 0;
    for await (const _ of runners.get('before').course.enrollments(context))
      count++;
    if (count !== expectedEnrollments)
      throw Error('Unexpected eligible enrollment count ' + count);
    console.log(
      JSON.stringify({
        stage: 'inventory',
        enrollments: count,
        readOnly: true,
        gatewayDeadlineMs: 8000,
      }),
    );
    for (let run = 0; run <= runs; run++) {
      for (const label of run % 2 ? ['after', 'before'] : ['before', 'after']) {
        const runner = runners.get(label);
        Object.keys(runner.metrics).forEach((key) => (runner.metrics[key] = 0));
        const started = performance.now();
        let status;
        try {
          const response = await fetch(
            runner.origin +
              '/api/v1/learning/me/recommendations?page=1&limit=100',
            {
              headers: { Authorization: `Bearer ${token}` },
              signal: AbortSignal.timeout(8000),
            },
          );
          await response.arrayBuffer();
          status = response.status;
        } catch (e) {
          if (e.name !== 'TimeoutError') throw e;
          status = 504;
        }
        const clientMs = Math.round(performance.now() - started);
        const result = await runner.pending();
        const workMs = Math.round(performance.now() - started);
        if (!result || result.status !== 200) {
          console.log(
            JSON.stringify({
              label,
              run,
              status: result?.status || status,
              clientMs,
              workMs,
              ...runner.metrics,
              code: result?.code,
              message: result?.message,
            }),
          );
          continue;
        }
        if (reference === undefined) reference = result.data;
        const equal = isDeepStrictEqual(reference, result.data);
        console.log(
          JSON.stringify({
            label,
            run,
            status,
            clientMs,
            workMs,
            ...runner.metrics,
            total: result.data.total,
            equal,
            hash: createHash('sha256')
              .update(JSON.stringify(result.data))
              .digest('hex'),
          }),
        );
        if (!equal) throw Error('Recommendation output changed');
      }
    }
  } finally {
    for (const runner of runners.values()) await runner.close();
  }
}
let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () =>
  main(JSON.parse(input)).catch((e) => {
    console.error(JSON.stringify({ error: e.name, message: e.message }));
    process.exitCode = 1;
  }),
);
