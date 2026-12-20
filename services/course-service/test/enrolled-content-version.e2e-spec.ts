import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { getMockUser } from '@lms/auth';
import { parseContract } from '@lms/contracts';
import { CoursesService } from '../src/modules/courses/courses.service';
import { CourseContentController } from '../src/modules/courses/course-content.controller';
import { CoursesController } from '../src/modules/courses/courses.controller';
import { CompletionPolicyService } from '../src/modules/completion-policy/completion-policy.service';
import { CompletionPolicyController } from '../src/modules/completion-policy/completion-policy.controller';
import { Course } from '../src/modules/courses/entities/course.entity';
import { CourseRevision } from '../src/modules/course-revisions/entities/course-revision.entity';
import { Enrollment } from '../src/modules/enrollments/entities/enrollment.entity';
import { Chapter } from '../src/modules/chapters/entities/chapter.entity';
import { Lesson } from '../src/modules/lessons/entities/lesson.entity';
import { LearningItem } from '../src/modules/learning-items/entities/learning-item.entity';
import { CompletionPolicy } from '../src/modules/completion-policy/entities/completion-policy.entity';
import { HttpExceptionFilter } from '../src/common/http-exception.filter';
import { CourseCacheService } from '../src/common/course-cache.service';

describe('Learner enrollment-pinned content delivery', () => {
  let app: INestApplication;
  const courseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const ids = [
    [
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      null,
    ],
    [
      'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      '11111111-1111-4111-8111-111111111111',
    ],
    [
      'ffffffff-ffff-4fff-8fff-ffffffffffff',
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
    ],
  ] as const;
  const course = {
    id: courseId,
    instructorId: getMockUser('instructorA').id,
    status: 'PUBLISHED',
    contentVersion: 5,
    initialPublishedContentVersion: 3,
    publishedRevisionId: ids[2][2],
  };
  let enrolledVersion = 3;
  let enrolled = true;
  let missingRevision = false;
  const enrollment = () =>
    enrolled ? { contentVersion: enrolledVersion, status: 'ACTIVE' } : null;
  const chapters = ids.map(([id, , revisionId], i) => ({
    id,
    revisionId,
    courseId,
    title: `Chapter v${i + 3}`,
    order: 1,
    version: 1,
    endSectionQuiz: null,
  }));
  const lessons = ids.map(([chapterId, id, revisionId], i) => ({
    id,
    chapterId,
    revisionId,
    courseId,
    title: `Lesson v${i + 3}`,
    order: 1,
    version: 1,
  }));
  const items = ids.map(([, lessonId, revisionId], i) => ({
    id: lessonId,
    lessonId,
    revisionId,
    courseId,
    title: `Item v${i + 3}`,
    body: `Reading v${i + 3}`,
    bodyFormat: 'PLAIN_TEXT',
    type: 'READING',
    order: 1,
    version: 1,
    contentVersion: i + 3,
    required: true,
  }));
  const repo = <T extends { id: string; revisionId: string | null }>(
    rows: T[],
  ) => ({
    findOneBy: jest.fn(
      async ({ id }: { id: string }) =>
        rows.find((row) => row.id === id) ?? null,
    ),
    find: jest.fn(async ({ where }: { where: { revisionId: unknown } }) =>
      rows.filter(
        (row) =>
          row.revisionId ===
          (typeof where.revisionId === 'string' ? where.revisionId : null),
      ),
    ),
  });
  const revisions = {
    findOneBy: jest.fn(
      async ({ contentVersion }: { contentVersion: number }) =>
        !missingRevision && contentVersion >= 4
          ? { id: ids[contentVersion - 3]?.[2] }
          : null,
    ),
  };
  const chapterRepo = repo(chapters);
  const lessonRepo = repo(lessons);
  const itemRepo = repo(items);

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.MOCK_AUTH = 'true';
    const module = await Test.createTestingModule({
      controllers: [
        CoursesController,
        CourseContentController,
        CompletionPolicyController,
      ],
      providers: [
        CoursesService,
        CourseCacheService,
        CompletionPolicyService,
        {
          provide: getRepositoryToken(Course),
          useValue: { findOneBy: async () => course },
        },
        { provide: getRepositoryToken(CourseRevision), useValue: revisions },
        {
          provide: getRepositoryToken(Enrollment),
          useValue: { findOneBy: async () => enrollment() },
        },
        { provide: getRepositoryToken(Chapter), useValue: chapterRepo },
        { provide: getRepositoryToken(Lesson), useValue: lessonRepo },
        { provide: getRepositoryToken(LearningItem), useValue: itemRepo },
        {
          provide: getRepositoryToken(CompletionPolicy),
          useValue: {
            manager: { findOneBy: async () => enrollment() },
            findOneBy: async ({
              contentVersion,
            }: {
              contentVersion: number;
            }) => ({
              courseId,
              contentVersion,
              requiredItemIds: [],
              requiredAssessments: [],
              chapterPolicies: [],
              sequence: 'FREE',
              certificateEnabled: false,
            }),
          },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();
  });
  beforeEach(() => {
    enrolledVersion = 3;
    enrolled = true;
    missingRevision = false;
    jest.clearAllMocks();
  });
  afterAll(async () => app.close());

  it.each([3, 4, 5])(
    'delivers exactly enrolled version %i through every learner read API',
    async (version) => {
      enrolledVersion = version;
      const [chapterId, lessonId, revisionId] = ids[version - 3]!;
      const read = (path: string) =>
        request(app.getHttpServer()).get(path).set('x-mock-user', 'studentA');
      const outline = await read(`/api/v1/courses/${courseId}/outline`).expect(
        200,
      );
      parseContract('CourseOutlineData', outline.body.data);
      expect(outline.body.data).toMatchObject({
        contentVersion: version,
        revisionId: revisionId ?? courseId,
      });
      expect(outline.body.data.chapters[0].lessons[0].items[0].body).toBe(
        `Reading v${version}`,
      );
      const chapterList = await read(
        `/api/v1/courses/${courseId}/chapters`,
      ).expect(200);
      expect(chapterList.body.data.map((c: { id: string }) => c.id)).toEqual([
        chapterId,
      ]);
      const lessonList = await read(
        `/api/v1/chapters/${chapterId}/lessons`,
      ).expect(200);
      expect(lessonList.body.data.map((l: { id: string }) => l.id)).toEqual([
        lessonId,
      ]);
      const itemList = await read(
        `/api/v1/lessons/${lessonId}/learning-items`,
      ).expect(200);
      expect(itemList.body.data[0].body).toBe(`Reading v${version}`);
      const policy = await read(
        `/api/v1/courses/${courseId}/completion-policy`,
      ).expect(200);
      expect(policy.body.data.contentVersion).toBe(version);
      const other = ids[version === 5 ? 0 : 2]!;
      await read(`/api/v1/chapters/${other[0]}/lessons`).expect(404);
      await read(`/api/v1/lessons/${other[1]}/learning-items`).expect(404);
    },
  );

  it('does not fall back to latest when a pinned revision is missing', async () => {
    enrolledVersion = 4;
    missingRevision = true;
    for (const suffix of ['outline', 'chapters', 'completion-policy']) {
      const result = await request(app.getHttpServer())
        .get(`/api/v1/courses/${courseId}/${suffix}`)
        .set('x-mock-user', 'studentA')
        .expect(409);
      expect(result.body.error.code).toBe('CONTENT_VERSION_MISMATCH');
    }
  });

  it('labels legacy original items with the pinned snapshot, never the latest course version', async () => {
    enrolledVersion = 3;
    const item = items[0]!;
    const originalVersion = item.contentVersion;
    item.contentVersion = 2; // Last draft edit before the initial publication.
    try {
      const outline = await request(app.getHttpServer())
        .get(`/api/v1/courses/${courseId}/outline`)
        .set('x-mock-user', 'studentA')
        .expect(200);
      expect(outline.body.data.contentVersion).toBe(3);
      expect(
        outline.body.data.chapters[0].lessons[0].items[0].contentVersion,
      ).toBe(3);
      const list = await request(app.getHttpServer())
        .get(`/api/v1/lessons/${ids[0]![1]}/learning-items`)
        .set('x-mock-user', 'studentA')
        .expect(200);
      expect(list.body.data[0].contentVersion).toBe(3);
      expect(item.contentVersion).toBe(2);
    } finally {
      item.contentVersion = originalVersion;
    }
  });

  it('denies users without enrollment, but owner/admin previews remain current', async () => {
    enrolled = false;
    await request(app.getHttpServer())
      .get(`/api/v1/courses/${courseId}/outline`)
      .set('x-mock-user', 'studentA')
      .expect(403);
    for (const user of ['instructorA', 'adminA']) {
      const result = await request(app.getHttpServer())
        .get(`/api/v1/courses/${courseId}/outline`)
        .set('x-mock-user', user)
        .expect(200);
      expect(result.body.data.contentVersion).toBe(5);
    }
  });
});
