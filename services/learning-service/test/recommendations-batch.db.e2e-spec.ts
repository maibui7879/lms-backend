import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { In } from 'typeorm';
import type { DataSource, EntityManager } from 'typeorm';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import {
  LearningDatabase,
  createLearningDataSource,
} from '../src/database/learning-database';
import { CourseClient } from '../src/integrations/course.client';
import { QuizClient } from '../src/integrations/quiz.client';
import { CourseSkill } from '../src/modules/mastery/entities/course-skill.entity';
import { AssessmentAttempt } from '../src/modules/progress-sync/entities/assessment-attempt.entity';
import { bearerFor } from './fixtures/identity-auth';
// Shared generated Course fixtures used by the PRG-01 PostgreSQL benchmark.
const { elevenCourseProgress } =
  require('./fixtures/eleven-course-progress.cjs') as {
    elevenCourseProgress: () => {
      enrollment: import('@lms/contracts').EnrollmentSnapshotData;
      structure: import('@lms/contracts').CourseLearningStructure;
      course: import('@lms/contracts').CourseData;
      lessons: import('@lms/contracts').LessonOutline[];
      grades: import('@lms/contracts').GradedAssessmentSummary[];
    }[];
  };

const databaseUrl = process.env.TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite('ADP/MST batch evidence with eleven enrollments and PostgreSQL', () => {
  const rows = elevenCourseProgress().map((entry) => ({
    ...entry,
    skillId: randomUUID(),
  }));
  const courseIds = rows.map((row) => row.course.id);
  const env = { ...process.env };
  let source: DataSource;
  let app: INestApplication<App>;
  let database: LearningDatabase;
  let activeCount = 11;
  let activeStructures = 0;
  let peakStructures = 0;
  const sql: string[] = [];
  const course = {
    async *enrollments(context: { userId: string }) {
      if (context.userId === rows[0].enrollment.userId)
        yield* rows.slice(0, activeCount).map((row) => row.enrollment);
    },
    async structures(batch: { courseId: string }[]) {
      return batch.map(
        (enrollment) =>
          rows.find((row) => row.course.id === enrollment.courseId)!.structure,
      );
    },
    async structure(enrollment: { courseId: string }) {
      activeStructures++;
      peakStructures = Math.max(peakStructures, activeStructures);
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return rows.find((row) => row.course.id === enrollment.courseId)!
          .structure;
      } finally {
        activeStructures--;
      }
    },
  };

  beforeAll(async () => {
    const url = new URL(databaseUrl!);
    if (
      !['127.0.0.1', 'localhost'].includes(url.hostname) ||
      !url.pathname.endsWith('_test')
    )
      throw Error('Use a dedicated local *_test PostgreSQL database');
    source = createLearningDataSource(databaseUrl);
    await source.initialize();
    await source.runMigrations();
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = databaseUrl;
    delete process.env.RABBITMQ_URL;
    for (const row of rows) {
      row.lessons[0].skillIds = [row.skillId];
      await source.getRepository(CourseSkill).insert({
        id: row.skillId,
        courseId: row.course.id,
        name: `Skill ${row.course.title}`,
        description: '',
        status: 'ACTIVE',
        version: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CourseClient)
      .useValue(course)
      .overrideProvider(QuizClient)
      .useValue({ recommendationContext: async () => null })
      .compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    database = app.get(LearningDatabase);
    await database.run(async (db) => {
      db.logger = {
        logQuery: (query) => sql.push(query),
        logQueryError() {},
        logQuerySlow() {},
        logSchemaBuild() {},
        logMigration() {},
        log() {},
      };
    });
  });

  async function grade(
    row = rows[0],
    score = 3,
    questionCount = 5,
    gradedAt = row.grades[1].gradedAt,
  ) {
    const result = {
      ...row.grades[1],
      attemptId: randomUUID(),
      score,
      maxScore: 10,
      passed: score >= 7,
      gradedAt,
      skillScores: [
        { skillId: row.skillId, score, maxScore: 10, questionCount },
      ],
    };
    await source.getRepository(AssessmentAttempt).insert({
      attemptId: result.attemptId,
      assessmentVersion: result.assessmentVersion,
      eventId: randomUUID(),
      userId: result.userId,
      courseId: result.courseId,
      gradedAt: new Date(result.gradedAt),
      result,
    });
  }
  beforeEach(async () => {
    await source
      .getRepository(AssessmentAttempt)
      .delete({ courseId: In(courseIds) });
    for (const row of rows) await grade(row);
    activeCount = 11;
    peakStructures = 0;
    sql.length = 0;
  });
  afterAll(async () => {
    await app?.close();
    if (source?.isInitialized) {
      await source
        .getRepository(AssessmentAttempt)
        .delete({ courseId: In(courseIds) });
      await source
        .getRepository(CourseSkill)
        .delete({ courseId: In(courseIds) });
      await source.destroy();
    }
    process.env = env;
  });
  const get = (query = '') =>
    request(app.getHttpServer())
      .get(`/api/v1/learning/me/recommendations${query}`)
      .set('Authorization', bearerFor('studentB'));

  it.each([1, 11])(
    'reads one snapshot with nine SQL statements for %i courses and never writes or locks mastery',
    async (count) => {
      activeCount = count;
      const { body } = await get('?limit=100').expect(200);
      expect(body.data.total).toBe(count);
      expect(
        new Set(
          body.data.items.map((item: { courseId: string }) => item.courseId),
        ).size,
      ).toBe(count);
      expect(
        body.data.items.every(
          (item: { learningItemId: string | null }) =>
            item.learningItemId === null,
        ),
      ).toBe(true);
      expect(sql).toHaveLength(9);
      expect(
        sql.some((query) =>
          /pg_advisory|^\s*(INSERT|UPDATE|DELETE)\b/i.test(query),
        ),
      ).toBe(false);
      expect(sql).toContain('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      expect(peakStructures).toBe(count === 1 ? 1 : 0);
    },
  );
  it('does no database work for zero enrollments', async () => {
    activeCount = 0;
    expect((await get().expect(200)).body.data).toMatchObject({
      total: 0,
      items: [],
    });
    expect(sql).toEqual([]);
  });
  it('ranks before pagination and does not drop the eleventh course', async () => {
    const all = (await get('?limit=100').expect(200)).body.data.items;
    const page = (await get('?page=4&limit=3').expect(200)).body.data;
    expect(page).toMatchObject({ total: 11, page: 4, limit: 3 });
    expect(page.items).toEqual(all.slice(9, 12));
  });
  it('excludes insufficient evidence and proficient skills from the same cohort', async () => {
    await source
      .getRepository(AssessmentAttempt)
      .delete({ courseId: In(courseIds.slice(0, 2)) });
    await grade(rows[0], 3, 4);
    await grade(rows[1], 8, 5);
    const data = (await get('?limit=100').expect(200)).body.data;
    expect(data.total).toBe(9);
    expect(
      data.items.some((item: { courseId: string }) =>
        courseIds.slice(0, 2).includes(item.courseId),
      ),
    ).toBe(false);
  });
  it('keeps a consistent snapshot when a late grading event commits during the read', async () => {
    activeCount = 1;
    const original = database.readSnapshot.bind(database);
    const intercept = jest
      .spyOn(database, 'readSnapshot')
      .mockImplementationOnce(
        <T>(read: (manager: EntityManager, asOf: number) => Promise<T>) =>
          original(async (manager, asOf) => {
            // readSnapshot has already issued its clock SELECT, fixing the snapshot.
            // The event was graded before the cutoff but commits after that SELECT.
            await grade(rows[0], 10, 5, new Date(asOf - 1).toISOString());
            return read(manager, asOf);
          }),
      );
    try {
      expect((await get().expect(200)).body.data.total).toBe(1);
    } finally {
      intercept.mockRestore();
    }
    // (3+10)/(10+10) = 65%; next request sees it and no longer calls it weak.
    expect((await get().expect(200)).body.data.total).toBe(0);
  });
  it.each([5, 10])(
    'returns identical results for %i concurrent requests by the same learner without refresh writes',
    async (count) => {
      const results = await Promise.all(
        Array.from({ length: count }, () => get('?limit=100').expect(200)),
      );
      for (const result of results)
        expect(result.body.data).toEqual(results[0].body.data);
      expect(results[0].body.data.total).toBe(11);
      expect(sql).toHaveLength(count * 9);
      expect(
        sql.some((query) =>
          /pg_advisory|^\s*(INSERT|UPDATE|DELETE)\b/i.test(query),
        ),
      ).toBe(false);
    },
  );
});
