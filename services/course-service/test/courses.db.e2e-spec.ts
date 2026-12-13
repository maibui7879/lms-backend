import { randomUUID } from 'node:crypto';
import { Enrollment } from '../src/modules/enrollments/entities/enrollment.entity';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import ids from '@lms/contracts/fixtures/ids.json';
import { InternalService } from '../src/modules/internal/internal.service';
import { Course } from '../src/modules/courses/entities/course.entity';
import { Chapter } from '../src/modules/chapters/entities/chapter.entity';
import { Lesson } from '../src/modules/lessons/entities/lesson.entity';
import { LearningItem } from '../src/modules/learning-items/entities/learning-item.entity';
import { seedCourse } from '../src/database/seeds/course.seed';
import { databaseOptions } from '../src/config';

const testUrl = process.env.TEST_DATABASE_URL;
const suite = testUrl ? describe : describe.skip;
suite(
  'Course PostgreSQL persistence (requires dedicated *_test database)',
  () => {
    let app: INestApplication;
    let source: DataSource;
    let hadSeed = false;
    const created: string[] = [];
    const createdChapters: string[] = [];
    const createdLessons: string[] = [];
    const createdItems: string[] = [];
    const oldEnv = { ...process.env };
    beforeAll(async () => {
      const parsedUrl = new URL(testUrl!);
      const databaseName = parsedUrl.pathname.slice(1);
      const isLocalSupabase =
        ['127.0.0.1', 'localhost'].includes(parsedUrl.hostname) &&
        parsedUrl.port === '54322' &&
        databaseName === 'postgres';
      if (!databaseName.endsWith('_test') && !isLocalSupabase)
        throw new Error(
          'TEST_DATABASE_URL must name a disposable *_test database or Supabase local postgres',
        );
      process.env.DATABASE_URL = testUrl;
      process.env.NODE_ENV = 'test';
      process.env.MOCK_AUTH = 'true';
      process.env.DB_SYNC = 'false';
      const migrationSource = new DataSource(
        databaseOptions(process.env) as import('typeorm').DataSourceOptions,
      );
      try {
        await migrationSource.initialize();
        await migrationSource.runMigrations({ transaction: 'all' });
      } finally {
        if (migrationSource.isInitialized) await migrationSource.destroy();
      }
      // Load after the test environment is set; require also lets Jest resolve
      // the TypeScript source without Node's extensionless ESM import rules.
      const { AppModule } =
        require('../src/app.module') as typeof import('../src/app.module.js');
      const module = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = module.createNestApplication();
      await app.init();
      source = app.get(DataSource);
      hadSeed = await source
        .getRepository(Course)
        .existsBy({ id: ids.courses.draftCourse });
    }, 30000);
    afterAll(async () => {
      if (source?.isInitialized) {
        for (const id of createdItems)
          await source.getRepository(LearningItem).delete(id);
        for (const id of createdLessons)
          await source.getRepository(Lesson).delete(id);
        for (const id of createdChapters)
          await source.getRepository(Chapter).delete(id);
        for (const id of created) await source.getRepository(Course).delete(id);
        if (!hadSeed)
          await source.getRepository(Course).delete(ids.courses.draftCourse);
      }
      if (app) await app.close();
      process.env = oldEnv;
    });
    it('retains hello and persists a generated course independently of the seed', async () => {
      await request(app.getHttpServer())
        .get('/')
        .expect(200)
        .expect('Hello World!');
      const result = await request(app.getHttpServer())
        .post('/api/v1/courses')
        .set('x-mock-user', 'instructorA')
        .send({ title: 'Database integration', description: 'Synthetic test' })
        .expect(201);
      created.push(result.body.data.id);
      const row = await source
        .getRepository(Course)
        .findOneByOrFail({ id: created[0] });
      const enrollments = source.getRepository(Enrollment);
      const enrolledAt = new Date();
      const members = [randomUUID(), randomUUID()].sort();
      try {
        await enrollments.insert(
          members.map((id) => ({
            id,
            courseId: row.id,
            userId: randomUUID(),
            enrolledAt,
            contentVersion: 1,
          })),
        );
        const roster = (page: number, actor = 'instructorA') =>
          request(app.getHttpServer())
            .get(`/api/v1/courses/${row.id}/learners?page=${page}&limit=1`)
            .set('x-mock-user', actor);
        for (const [index, id] of members.entries()) {
          const response = await roster(index + 1).expect(200);
          expect(response.body.data).toMatchObject({
            total: 2,
            items: [
              {
                enrollment: {
                  enrollmentId: id,
                  enrolledAt: enrolledAt.toISOString(),
                },
              },
            ],
          });
        }
        expect((await roster(3).expect(200)).body.data).toMatchObject({
          total: 2,
          items: [],
        });
        const readPage = (page: number, actor = 'instructorA') =>
          request(app.getHttpServer())
            .get(`/api/v1/courses/${row.id}/learners?page=${page}&limit=100`)
            .set('x-mock-user', actor);
        const [head, tail] = await Promise.all([
          readPage(1).expect(200),
          readPage(2).expect(200),
          readPage(1, 'instructorB').expect(403),
        ]);
        expect(head.body.data).toMatchObject({ page: 1, limit: 100, total: 2 });
        expect(head.body.data.items).toHaveLength(2);
        expect(tail.body.data).toMatchObject({
          page: 2,
          limit: 100,
          total: 2,
          items: [],
        });
        await roster(1, 'instructorB').expect(403);
      } finally {
        await enrollments.delete(members);
      }
      expect(row.instructorId).toBe(ids.users.instructorA);
      expect(row.status).toBe('DRAFT');
      expect(row.createdAt).toBeInstanceOf(Date);
      expect(row.id).not.toBe(ids.courses.draftCourse);

      const chapter = await request(app.getHttpServer())
        .post(`/api/v1/courses/${created[0]}/chapters`)
        .set('x-mock-user', 'instructorA')
        .send({ title: 'Database chapter' })
        .expect(201);
      createdChapters.push(chapter.body.data.id);
      expect(chapter.body.data).toMatchObject({
        courseId: created[0],
        title: 'Database chapter',
        order: 1,
        version: 1,
      });

      const lesson = await request(app.getHttpServer())
        .post(`/api/v1/chapters/${chapter.body.data.id}/lessons`)
        .set('x-mock-user', 'instructorA')
        .send({ title: 'Database lesson' })
        .expect(201);
      createdLessons.push(lesson.body.data.id);
      expect(lesson.body.data).toMatchObject({
        courseId: created[0],
        chapterId: chapter.body.data.id,
        title: 'Database lesson',
        order: 1,
        version: 1,
      });

      const item = await request(app.getHttpServer())
        .post(`/api/v1/lessons/${lesson.body.data.id}/items`)
        .set('x-mock-user', 'instructorA')
        .send({
          type: 'READING',
          title: 'Database item',
          body: 'Database body',
          required: true,
        })
        .expect(201);
      createdItems.push(item.body.data.id);
      expect(item.body.data).toMatchObject({
        courseId: created[0],
        lessonId: lesson.body.data.id,
        type: 'READING',
        order: 1,
        version: 1,
      });
      const itemRow = await source
        .getRepository(LearningItem)
        .findOneByOrFail({ id: item.body.data.id });
      expect(itemRow.body).toBe('Database body');

      const outline = await request(app.getHttpServer())
        .get(`/api/v1/courses/${created[0]}/outline`)
        .set('x-mock-user', 'instructorA')
        .expect(200);
      const internal = app.get(InternalService);
      const snapshot = { courseId: row.id, contentVersion: 4 };
      const batch = await internal.getLearningStructures([snapshot]);
      expect(batch).toEqual([
        await internal.getLearningStructure(row.id, snapshot),
      ]);
      expect(batch[0]?.completionPolicy.requiredItemIds).toEqual([itemRow.id]);
      await expect(
        internal.getLearningStructures([
          snapshot,
          { ...snapshot, contentVersion: 5 },
        ]),
      ).rejects.toMatchObject({ status: 409 });
      expect(outline.body.data).toMatchObject({
        courseId: created[0],
        // Initial 1 + chapter + lesson + learning item = 4.
        contentVersion: 4,
        chapters: [
          {
            id: chapter.body.data.id,
            lessons: [
              {
                id: lesson.body.data.id,
                items: [{ id: item.body.data.id, type: 'READING' }],
              },
            ],
          },
        ],
      });
    });
    it('seeds twice without overwriting existing records or POST-created courses', async () => {
      await seedCourse(source);
      const before = await source
        .getRepository(Course)
        .findOneByOrFail({ id: ids.courses.draftCourse });
      await seedCourse(source);
      const after = await source
        .getRepository(Course)
        .findOneByOrFail({ id: ids.courses.draftCourse });
      expect(after).toEqual(before);
      expect(
        await source.getRepository(Course).existsBy({ id: created[0] }),
      ).toBe(true);
    });
  },
);
