import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { parseContract } from '@lms/contracts';
import { InternalController } from '../src/modules/internal/internal.controller';
import { InternalService } from '../src/modules/internal/internal.service';
import { InternalServiceGuard } from '../src/common/internal-service.guard';
import { EnrollmentsService } from '../src/modules/enrollments/enrollments.service';
import { CompletionPolicyService } from '../src/modules/completion-policy/completion-policy.service';
import { Course } from '../src/modules/courses/entities/course.entity';
import { CourseRevision } from '../src/modules/course-revisions/entities/course-revision.entity';
import { Chapter } from '../src/modules/chapters/entities/chapter.entity';
import { Lesson } from '../src/modules/lessons/entities/lesson.entity';
import { LearningItem } from '../src/modules/learning-items/entities/learning-item.entity';
import { Enrollment } from '../src/modules/enrollments/entities/enrollment.entity';
import { HttpExceptionFilter } from '../src/common/http-exception.filter';

describe('Snapshot-scoped quiz content references', () => {
  let app: INestApplication;
  const courseId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const chapterId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const lessonId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const quizId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const itemQuiz = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const revisionId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const instructorId = '11111111-1111-4111-8111-111111111111';
  const course = {
    id: courseId,
    instructorId,
    status: 'PUBLISHED',
    contentVersion: 5,
    initialPublishedContentVersion: 3,
    publishedRevisionId: revisionId,
  };
  const courses = { findOneBy: jest.fn() };
  const revisions = { findOneBy: jest.fn() };
  const chapters = { find: jest.fn() };
  const lessons = { find: jest.fn() };
  const items = { find: jest.fn() };
  const policies = { getForInternal: jest.fn() };
  const path = `/api/v1/internal/quizzes/${quizId}/reference`;
  const query = { courseId, contentVersion: 3 };
  const chapter = {
    id: chapterId,
    courseId,
    revisionId: null,
    title: 'Chapter',
    order: 1,
    version: 1,
    endSectionQuiz: { quizId, assessmentVersion: 2, passingScorePercent: 80 },
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [InternalController],
      providers: [
        InternalService,
        { provide: EnrollmentsService, useValue: {} },
        { provide: CompletionPolicyService, useValue: policies },
        { provide: getRepositoryToken(Course), useValue: courses },
        { provide: getRepositoryToken(CourseRevision), useValue: revisions },
        { provide: getRepositoryToken(Chapter), useValue: chapters },
        { provide: getRepositoryToken(Lesson), useValue: lessons },
        { provide: getRepositoryToken(LearningItem), useValue: items },
        { provide: getRepositoryToken(Enrollment), useValue: {} },
      ],
    })
      .overrideGuard(InternalServiceGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();
  });
  beforeEach(() => {
    jest.clearAllMocks();
    courses.findOneBy.mockResolvedValue(course);
    revisions.findOneBy.mockResolvedValue(null);
    chapters.find.mockResolvedValue([chapter]);
    lessons.find.mockResolvedValue([
      {
        id: lessonId,
        courseId,
        chapterId,
        revisionId: null,
        title: 'Lesson',
        order: 1,
        version: 1,
      },
    ]);
    items.find.mockResolvedValue([
      {
        id: lessonId,
        lessonId,
        courseId,
        revisionId: null,
        title: 'Quiz item',
        type: 'QUIZ',
        quizId: itemQuiz,
        assessmentVersion: 4,
        required: true,
        contentVersion: 1,
        version: 1,
        order: 1,
      },
    ]);
    policies.getForInternal.mockResolvedValue({
      requiredItemIds: [],
      requiredAssessments: [],
      chapterPolicies: [
        {
          chapterId,
          requiredItemIds: [],
          requiredAssessments: [
            { quizId, assessmentVersion: 2, passingScorePercent: 80 },
          ],
        },
      ],
    });
  });
  afterAll(async () => app.close());

  it('returns end-chapter reference in the original published snapshot', async () => {
    const result = await request(app.getHttpServer())
      .get(path)
      .query(query)
      .expect(200);
    parseContract('CourseContentReference', result.body.data);
    expect(result.body.data).toMatchObject({
      placement: 'SECTION_END',
      courseId,
      chapterId,
      lessonId: null,
      learningItemId: null,
      quizId,
      contentVersion: 3,
      assessmentVersion: 2,
      published: true,
      requiredForCompletion: true,
    });
    expect(policies.getForInternal).toHaveBeenCalledWith(courseId, 3);
    expect(chapters.find.mock.calls[0][0].where.revisionId.type).toBe('isNull');
  });

  it('returns a lesson reference and derives requirement from policy, not item.required', async () => {
    const result = await request(app.getHttpServer())
      .get(`/api/v1/internal/quizzes/${itemQuiz}/reference`)
      .query(query)
      .expect(200);
    parseContract('CourseContentReference', result.body.data);
    expect(result.body.data).toMatchObject({
      placement: 'LESSON',
      chapterId,
      lessonId,
      learningItemId: lessonId,
      contentVersion: 3,
      assessmentVersion: 4,
      requiredForCompletion: false,
    });
    policies.getForInternal.mockResolvedValue({
      requiredItemIds: [lessonId],
      requiredAssessments: [],
      chapterPolicies: [],
    });
    const required = await request(app.getHttpServer())
      .get(`/api/v1/internal/quizzes/${itemQuiz}/reference`)
      .query(query)
      .expect(200);
    expect(required.body.data.requiredForCompletion).toBe(true);
  });

  it.each([4, 5])(
    'selects the exact published revision %i rather than arbitrary quiz rows',
    async (contentVersion) => {
      revisions.findOneBy.mockResolvedValue({ id: revisionId });
      const result = await request(app.getHttpServer())
        .get(path)
        .query({ courseId, contentVersion })
        .expect(200);
      expect(result.body.data.contentVersion).toBe(contentVersion);
      expect(revisions.findOneBy).toHaveBeenCalledWith({
        courseId,
        contentVersion,
        status: 'PUBLISHED',
      });
      expect(chapters.find).toHaveBeenCalledWith(
        expect.objectContaining({ where: { courseId, revisionId } }),
      );
    },
  );

  it('does not treat a mismatched assessment version as required', async () => {
    policies.getForInternal.mockResolvedValue({
      requiredItemIds: [],
      requiredAssessments: [{ quizId, assessmentVersion: 99 }],
      chapterPolicies: [],
    });
    const result = await request(app.getHttpServer())
      .get(path)
      .query(query)
      .expect(200);
    expect(result.body.data.requiredForCompletion).toBe(false);
  });

  it('marks an unpublished original false and a published historical revision true', async () => {
    courses.findOneBy.mockResolvedValue({
      ...course,
      status: 'DRAFT',
      contentVersion: 3,
      initialPublishedContentVersion: null,
      publishedRevisionId: null,
    });
    const draft = await request(app.getHttpServer())
      .get(path)
      .query(query)
      .expect(200);
    expect(draft.body.data.published).toBe(false);
    courses.findOneBy.mockResolvedValue({ ...course, status: 'REJECTED' });
    revisions.findOneBy.mockResolvedValue({ id: revisionId });
    const historical = await request(app.getHttpServer())
      .get(path)
      .query({ courseId, contentVersion: 4 })
      .expect(200);
    expect(historical.body.data.published).toBe(true);
  });

  it('returns 404 for no reference or missing course and 409 for unavailable snapshots', async () => {
    chapters.find.mockResolvedValue([]);
    await request(app.getHttpServer()).get(path).query(query).expect(404);
    await request(app.getHttpServer())
      .get(path)
      .query({ courseId, contentVersion: 4 })
      .expect(409);
    await request(app.getHttpServer())
      .get(path)
      .query({ courseId, contentVersion: 6 })
      .expect(409);
    courses.findOneBy.mockResolvedValue(null);
    await request(app.getHttpServer()).get(path).query(query).expect(404);
  });

  it('rejects ambiguous references instead of picking the first', async () => {
    items.find.mockResolvedValue([
      {
        id: lessonId,
        lessonId,
        courseId,
        type: 'QUIZ',
        quizId,
        assessmentVersion: 2,
        contentVersion: 3,
        order: 1,
        version: 1,
      },
    ]);
    const result = await request(app.getHttpServer())
      .get(path)
      .query(query)
      .expect(409);
    expect(result.body.error.code).toBe('REVISION_CONFLICT');
  });

  it.each([
    {},
    { courseId },
    { contentVersion: 3 },
    { courseId: 'bad', contentVersion: 3 },
    { courseId, contentVersion: '1.5' },
    { courseId, contentVersion: '1e2' },
    { courseId, contentVersion: '0' },
    { ...query, unexpected: true },
  ])(
    'validates explicit snapshot query %j before querying repositories',
    async (invalid) => {
      await request(app.getHttpServer()).get(path).query(invalid).expect(400);
      expect(courses.findOneBy).not.toHaveBeenCalled();
    },
  );
});
