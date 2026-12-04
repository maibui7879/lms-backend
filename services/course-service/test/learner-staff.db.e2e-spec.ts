import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getMockUser } from '@lms/auth';
import type { AuthUser } from '@lms/contracts';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { databaseOptions } from '../src/config';
import { CourseAuthGuard } from '../src/common/course-auth.guard';
import { Course } from '../src/modules/courses/entities/course.entity';
import { Enrollment } from '../src/modules/enrollments/entities/enrollment.entity';
import { InternalService } from '../src/modules/internal/internal.service';
import { Chapter } from '../src/modules/chapters/entities/chapter.entity';
import { Lesson } from '../src/modules/lessons/entities/lesson.entity';

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite(
  'Staff learner access: HTTP and real PostgreSQL, fixture authentication',
  () => {
    let app: INestApplication;
    let source: DataSource;
    let actor: AuthUser;
    const beforeEnv = { ...process.env };
    beforeAll(async () => {
      const url = new URL(process.env.TEST_DATABASE_URL!);
      const localWsl =
        process.env.ALLOW_WSL_TEST_DATABASE === 'true' &&
        /^172\.(1[6-9]|2\d|3[01])\./.test(url.hostname) &&
        url.port === '55433';
      if (
        (!['localhost', '127.0.0.1'].includes(url.hostname) && !localWsl) ||
        !url.pathname.endsWith('_test')
      )
        throw new Error('Only a dedicated local *_test database is permitted');
      process.env.DATABASE_URL = url.toString();
      process.env.NODE_ENV = 'test';
      process.env.MOCK_AUTH = 'true';
      process.env.DB_SYNC = 'false';
      const migrations = new DataSource(
        databaseOptions(process.env) as import('typeorm').DataSourceOptions,
      );
      await migrations.initialize();
      try {
        await migrations.runMigrations({ transaction: 'all' });
      } finally {
        await migrations.destroy();
      }
      const { AppModule } =
        require('../src/app.module') as typeof import('../src/app.module.js');
      const module = await Test.createTestingModule({ imports: [AppModule] })
        .overrideGuard(CourseAuthGuard)
        .useValue({
          canActivate(context: ExecutionContext) {
            context.switchToHttp().getRequest().user = actor;
            return true;
          },
        })
        .compile();
      app = module.createNestApplication();
      await app.init();
      source = app.get(DataSource);
    }, 45000);
    afterAll(async () => {
      await app?.close();
      process.env = beforeEnv;
    });
    beforeEach(() => {
      actor = getMockUser('studentA');
    });
    async function course(owner = getMockUser('instructorB').id) {
      return source.getRepository(Course).save(
        source.getRepository(Course).create({
          title: 'Synthetic learner staff scenario',
          description: 'Disposable test fixture',
          instructorId: owner,
          status: 'PUBLISHED',
          moderationStatus: 'ACTIVE',
          contentVersion: 1,
          initialPublishedContentVersion: 1,
        }),
      );
    }
    it.each(['STUDENT', 'INSTRUCTOR', 'ADMIN'] as const)(
      '%s enrolls in another course and duplicate enrollment is rejected',
      async (role) => {
        actor = { ...actor, role };
        const row = await course();
        const result = await request(app.getHttpServer())
          .post(`/api/v1/courses/${row.id}/enrollments`)
          .send({})
          .expect(201);
        expect(result.body.data.userId).toBe(actor.id);
        await request(app.getHttpServer())
          .post(`/api/v1/courses/${row.id}/enrollments`)
          .send({})
          .expect(409);
        expect(
          await source
            .getRepository(Enrollment)
            .countBy({ courseId: row.id, userId: actor.id }),
        ).toBe(1);
      },
    );
    it.each(['INSTRUCTOR', 'ADMIN'] as const)(
      'blocks %s self-enrollment without persisting anything',
      async (role) => {
        actor = { ...actor, role };
        const row = await course(actor.id);
        await request(app.getHttpServer())
          .post(`/api/v1/courses/${row.id}/enrollments`)
          .send({})
          .expect(403);
        expect(
          await source.getRepository(Enrollment).countBy({ courseId: row.id }),
        ).toBe(0);
        await source.getRepository(Enrollment).save({
          courseId: row.id,
          userId: actor.id,
          status: 'ACTIVE',
          contentVersion: 1,
          enrolledAt: new Date(),
        });
        expect(
          await app
            .get(InternalService)
            .checkCourseAccess({ courseId: row.id, userId: actor.id }),
        ).toMatchObject({ allowed: false, reason: 'ENROLLMENT_REQUIRED' });
      },
    );
    it('preserves enrollment when the same student becomes an instructor', async () => {
      const row = await course();
      const enrolled = await request(app.getHttpServer())
        .post(`/api/v1/courses/${row.id}/enrollments`)
        .send({})
        .expect(201);
      actor = { ...actor, role: 'INSTRUCTOR' };
      const mine = await request(app.getHttpServer())
        .get('/api/v1/enrollments/me')
        .expect(200);
      expect(mine.body.data.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            enrollment: expect.objectContaining({
              enrollmentId: enrolled.body.data.enrollmentId,
              userId: actor.id,
            }),
          }),
        ]),
      );
      await request(app.getHttpServer())
        .get(`/api/v1/courses/${row.id}/outline`)
        .expect(200);
    });
    it('does not grant admin instructor authoring privileges', async () => {
      actor = getMockUser('adminA');
      await request(app.getHttpServer())
        .post('/api/v1/courses')
        .send({ title: 'Must fail', description: 'Not an instructor' })
        .expect(403);
    });
    it('rechecks suspension and cancellation in the internal learner gate', async () => {
      actor = getMockUser('instructorA');
      const row = await course();
      const enrolled = await request(app.getHttpServer())
        .post(`/api/v1/courses/${row.id}/enrollments`)
        .send({})
        .expect(201);
      const gate = app.get(InternalService);
      const query = { courseId: row.id, userId: actor.id };
      expect(await gate.checkCourseAccess(query)).toMatchObject({
        allowed: true,
      });
      await source
        .getRepository(Course)
        .update(row.id, { moderationStatus: 'SUSPENDED' });
      expect(await gate.checkCourseAccess(query)).toMatchObject({
        allowed: false,
      });
      await source
        .getRepository(Course)
        .update(row.id, { moderationStatus: 'ACTIVE' });
      await request(app.getHttpServer())
        .delete(`/api/v1/enrollments/${enrolled.body.data.enrollmentId}`)
        .expect(204);
      expect(await gate.checkCourseAccess(query)).toMatchObject({
        allowed: false,
        reason: 'ENROLLMENT_REQUIRED',
      });
    });
    it('keeps admin learner discussions on the enrolled snapshot after publication changes', async () => {
      actor = getMockUser('adminA');
      const row = await course();
      const chapter = await source
        .getRepository(Chapter)
        .save({ courseId: row.id, title: 'Original chapter', order: 1 });
      const lesson = await source.getRepository(Lesson).save({
        courseId: row.id,
        chapterId: chapter.id,
        title: 'Original lesson',
        order: 1,
      });
      await request(app.getHttpServer())
        .post(`/api/v1/courses/${row.id}/enrollments`)
        .send({})
        .expect(201);
      await source.getRepository(Course).update(row.id, { contentVersion: 2 });
      await request(app.getHttpServer())
        .get(
          `/api/v1/courses/${row.id}/discussions?view=LEARNING&lessonId=${lesson.id}`,
        )
        .expect(200);
      await request(app.getHttpServer())
        .get(`/api/v1/courses/${row.id}/outline`)
        .expect(200)
        .expect(({ body }) => {
          expect(body.data.contentVersion).toBe(1);
        });
      await request(app.getHttpServer())
        .get(`/api/v1/courses/${row.id}/completion-policy`)
        .expect(200)
        .expect(({ body }) => {
          expect(body.data.contentVersion).toBe(1);
        });
      actor = getMockUser('studentB');
      await request(app.getHttpServer())
        .get(`/api/v1/courses/${row.id}/discussions?view=MANAGEMENT`)
        .expect(403);
    });
  },
);
