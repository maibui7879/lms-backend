import type { CourseOutlineData, CreateQuizRequest } from '@lms/contracts';
import { CourseClient } from './course.client';

const courseId = '11111111-1111-4111-8111-111111111111';
const chapterId = '22222222-2222-4222-8222-222222222222';
const lessonId = '33333333-3333-4333-8333-333333333333';
const revisionId = '44444444-4444-4444-8444-444444444444';
const request: CreateQuizRequest = {
  courseId,
  chapterId,
  lessonId,
  placement: 'LESSON',
  title: 'Lesson quiz',
  policy: {
    quizType: 'GRADED',
    durationSeconds: 900,
    passingScorePercent: 70,
    maxAttempts: 2,
    requiredForCompletion: true,
    shuffleQuestions: false,
    shuffleChoices: false,
    reviewPolicy: 'AFTER_SUBMISSION',
  },
};
const outline: CourseOutlineData = {
  courseId,
  revisionId,
  contentVersion: 1,
  chapters: [
    {
      id: chapterId,
      courseId,
      revisionId,
      title: 'Chapter',
      order: 1,
      version: 1,
      endSectionQuiz: null,
      lessons: [
        {
          id: lessonId,
          courseId,
          revisionId,
          chapterId,
          title: 'Lesson',
          order: 1,
          version: 1,
          items: [],
        },
      ],
    },
  ],
};

describe('CourseClient', () => {
  const originalFetch = global.fetch;
  const originalCourseUrl = process.env.COURSE_URL;
  const originalMockAuth = process.env.MOCK_AUTH;
  const originalServiceToken = process.env.COURSE_SERVICE_TOKEN;
  const originalNodeEnv = process.env.NODE_ENV;
  const fetchMock = jest.fn();
  const context = {
    authorization: 'Bearer user.jwt.token',
    requestId: 'request-123',
  };
  it('rejects attempts started before the current enrollment', async () => {
    process.env.NODE_ENV = 'test';
    process.env.COURSE_SERVICE_TOKEN = 'test-internal-course-token';
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: {
            allowed: true,
            enrollmentId: chapterId,
            contentVersion: 1,
            enrolledAt: '2026-12-04T00:00:00.000Z',
          },
          meta: { requestId: 'test-access-check' },
        }),
        { status: 200 },
      ),
    );
    await expect(
      new CourseClient().requireLearnerCourseAccess(
        courseId,
        lessonId,
        context,
        new Date('2026-12-03T00:00:00Z'),
      ),
    ).rejects.toMatchObject({ response: { code: 'ENROLLMENT_REQUIRED' } });
  });
  const reviewsResponse = () =>
    new Response(
      JSON.stringify({
        data: { items: [], page: 1, limit: 1, total: 0 },
        meta: { requestId: 'course-request-123' },
      }),
      { status: 200 },
    );
  const outlineResponse = (data: unknown = outline, status = 200) =>
    new Response(
      JSON.stringify({
        data,
        meta: { requestId: 'course-request-123' },
      }),
      { status },
    );

  const ownedCourse = (id = courseId, instructorId = courseId) => ({
    id,
    instructorId,
    title: 'Course',
    description: '',
    thumbnailUrl: null,
    status: 'DRAFT',
    moderationStatus: 'ACTIVE',
    version: 1,
    contentVersion: 1,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
  });

  it('loads every page of owned courses using the authenticated user credentials', async () => {
    const courses = Array.from({ length: 101 }, (_, index) =>
      ownedCourse(
        `11111111-1111-4111-8111-${String(index + 1).padStart(12, '0')}`,
      ),
    );
    fetchMock
      .mockResolvedValueOnce(
        outlineResponse({
          items: courses.slice(0, 100),
          page: 1,
          limit: 100,
          total: 101,
        }),
      )
      .mockResolvedValueOnce(
        outlineResponse({
          items: courses.slice(100),
          page: 2,
          limit: 100,
          total: 101,
        }),
      );
    await expect(
      new CourseClient().managedCourseIds(courseId, context),
    ).resolves.toEqual(courses.map((course) => course.id));
    expect(String(fetchMock.mock.calls[1][0])).toBe(
      'http://course.test/api/v1/instructor/courses?page=2&limit=100',
    );
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
      Authorization: context.authorization,
      'X-Request-Id': context.requestId,
    });
  });

  it('checks a course filter through the instructor ownership endpoint', async () => {
    fetchMock.mockResolvedValueOnce(outlineResponse(ownedCourse()));
    await expect(
      new CourseClient().managedCourseIds(courseId, context, courseId),
    ).resolves.toEqual([courseId]);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      `http://course.test/api/v1/instructor/courses/${courseId}`,
    );
  });

  it('propagates a rejected course filter without returning quiz access', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    await expect(
      new CourseClient().managedCourseIds(courseId, context, courseId),
    ).rejects.toMatchObject({ response: { code: 'NOT_COURSE_OWNER' } });
  });

  it('rejects unexpected course owners in an upstream response', async () => {
    fetchMock.mockResolvedValueOnce(
      outlineResponse({
        items: [ownedCourse(courseId, chapterId)],
        page: 1,
        limit: 100,
        total: 1,
      }),
    );
    await expect(
      new CourseClient().managedCourseIds(courseId, context),
    ).rejects.toMatchObject({ response: { code: 'SERVICE_UNAVAILABLE' } });
  });

  it('returns no course ids for an instructor without courses', async () => {
    fetchMock.mockResolvedValueOnce(
      outlineResponse({ items: [], page: 1, limit: 100, total: 0 }),
    );
    await expect(
      new CourseClient().managedCourseIds(courseId, context),
    ).resolves.toEqual([]);
  });

  it('rejects malformed course pagination rather than widening access', async () => {
    fetchMock.mockResolvedValueOnce(
      outlineResponse({ items: [], page: 1, limit: 100, total: 1 }),
    );
    await expect(
      new CourseClient().managedCourseIds(courseId, context),
    ).rejects.toMatchObject({ response: { code: 'SERVICE_UNAVAILABLE' } });
  });

  const revision = (status = 'DRAFT', cid = courseId) => ({
    id: revisionId,
    courseId: cid,
    baseContentVersion: 1,
    contentVersion: null,
    status,
    createdBy: courseId,
    createdAt: '2026-01-01T00:00:00.000Z',
    submittedAt: null,
    publishedAt: null,
    version: 1,
    updateType: 'NORMAL',
    migrationPolicy: 'KEEP_ENROLLED_VERSION',
  });

  it.each(['DRAFT', 'REJECTED'])(
    'uses the %s revision outline instead of current content',
    async (status) => {
      fetchMock
        .mockResolvedValueOnce(reviewsResponse())
        .mockResolvedValueOnce(outlineResponse(revision(status)))
        .mockResolvedValueOnce(outlineResponse());
      await new CourseClient().requireQuizPlacement(
        { ...request, revisionId },
        context,
      );
      expect(String(fetchMock.mock.calls[1][0])).toContain(
        `/course-revisions/${revisionId}`,
      );
      expect(String(fetchMock.mock.calls[2][0])).toContain(
        `/course-revisions/${revisionId}/outline`,
      );
    },
  );

  it.each(['IN_REVIEW', 'PUBLISHED'])(
    'rejects writes in a %s revision',
    async (status) => {
      fetchMock
        .mockResolvedValueOnce(reviewsResponse())
        .mockResolvedValueOnce(outlineResponse(revision(status)));
      await expect(
        new CourseClient().requireQuizPlacement(
          { ...request, revisionId },
          context,
        ),
      ).rejects.toMatchObject({ response: { code: 'REVISION_CONFLICT' } });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it('does not reject read-only question lists after revision publication', async () => {
    fetchMock
      .mockResolvedValueOnce(reviewsResponse())
      .mockResolvedValueOnce(outlineResponse(revision('PUBLISHED')))
      .mockResolvedValueOnce(outlineResponse());
    await expect(
      new CourseClient().requireQuizPlacement(
        { ...request, revisionId },
        context,
        false,
      ),
    ).resolves.toBeUndefined();
  });

  it('rejects a revision owned by a different course without falling back', async () => {
    fetchMock
      .mockResolvedValueOnce(reviewsResponse())
      .mockResolvedValueOnce(outlineResponse(revision('DRAFT', lessonId)));
    await expect(
      new CourseClient().requireQuizPlacement(
        { ...request, revisionId },
        context,
      ),
    ).rejects.toMatchObject({ response: { code: 'CONTENT_VERSION_MISMATCH' } });
  });

  it('rejects revision access denied by Course', async () => {
    fetchMock
      .mockResolvedValueOnce(reviewsResponse())
      .mockResolvedValueOnce(outlineResponse({}, 403));
    await expect(
      new CourseClient().requireQuizPlacement(
        { ...request, revisionId },
        context,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('rejects an outline from a different revision', async () => {
    fetchMock
      .mockResolvedValueOnce(reviewsResponse())
      .mockResolvedValueOnce(outlineResponse(revision()))
      .mockResolvedValueOnce(
        outlineResponse({ ...outline, revisionId: courseId }),
      );
    await expect(
      new CourseClient().requireQuizPlacement(
        { ...request, revisionId },
        context,
      ),
    ).rejects.toMatchObject({ response: { code: 'CONTENT_VERSION_MISMATCH' } });
  });

  it.each(['LESSON', 'SECTION_END'] as const)(
    'checks %s publish references inside the authoring revision',
    async (placement) => {
      const quizId = '55555555-5555-4555-8555-555555555555';
      const copy = structuredClone(outline);
      if (placement === 'SECTION_END')
        copy.chapters[0].endSectionQuiz = {
          quizId,
          assessmentVersion: 1,
          passingScorePercent: request.policy.passingScorePercent,
        };
      else
        copy.chapters[0].lessons[0].items.push({
          id: quizId,
          courseId,
          lessonId,
          type: 'QUIZ',
          quizId,
          assessmentVersion: 1,
          title: 'Quiz',
          required: true,
          order: 1,
          contentVersion: 1,
          version: 1,
        });
      fetchMock
        .mockResolvedValueOnce(outlineResponse(revision()))
        .mockResolvedValueOnce(outlineResponse(copy));
      await new CourseClient().requirePublishReference(
        {
          ...request,
          placement,
          lessonId: placement === 'LESSON' ? lessonId : null,
          revisionId,
          id: quizId,
          assessmentVersion: 1,
        } as Parameters<CourseClient['requirePublishReference']>[0],
        context,
      );
      fetchMock
        .mockResolvedValueOnce(outlineResponse(revision()))
        .mockResolvedValueOnce(outlineResponse(copy));
      await expect(
        new CourseClient().hasQuizReference(
          quizId,
          courseId,
          context,
          revisionId,
        ),
      ).resolves.toBe(true);
    },
  );

  it('does not publish a quiz whose reference is absent from its revision', async () => {
    fetchMock
      .mockResolvedValueOnce(outlineResponse(revision()))
      .mockResolvedValueOnce(outlineResponse());
    await expect(
      new CourseClient().requirePublishReference(
        { ...request, revisionId, id: courseId, assessmentVersion: 1 },
        context,
      ),
    ).rejects.toMatchObject({ response: { code: 'CONTENT_VERSION_MISMATCH' } });
  });

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    process.env.COURSE_SERVICE_TOKEN = 'local-course-test-token';
    process.env.COURSE_URL = 'http://course.test';
    process.env.MOCK_AUTH = 'false';
    fetchMock.mockReset();
    global.fetch = fetchMock;
  });

  afterAll(() => {
    if (originalServiceToken === undefined)
      delete process.env.COURSE_SERVICE_TOKEN;
    else process.env.COURSE_SERVICE_TOKEN = originalServiceToken;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    global.fetch = originalFetch;
    if (originalCourseUrl === undefined) delete process.env.COURSE_URL;
    else process.env.COURSE_URL = originalCourseUrl;
    if (originalMockAuth === undefined) delete process.env.MOCK_AUTH;
    else process.env.MOCK_AUTH = originalMockAuth;
  });

  it('uses the local Course credential for access checks and preserves denial', async () => {
    fetchMock.mockResolvedValueOnce(
      outlineResponse({ allowed: false, reason: 'ENROLLMENT_REQUIRED' }),
    );
    await expect(
      new CourseClient().requireLearnerQuizAccess(
        { ...request, id: courseId, assessmentVersion: 1 },
        courseId,
        context,
      ),
    ).rejects.toMatchObject({ response: { code: 'ENROLLMENT_REQUIRED' } });
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe(
      'Bearer local-course-test-token',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reads the public outline and completion policy without Course internal access', async () => {
    const policy = {
      courseId,
      contentVersion: 1,
      requiredItemIds: ['00000000-0000-4000-8000-000000000221'],
      requiredAssessments: [],
      chapterPolicies: [],
      sequence: 'SEQUENTIAL',
      assessmentRule: 'ANY_PASSED_ATTEMPT_SAME_VERSION',
      certificateEnabled: false,
    };
    fetchMock
      .mockResolvedValueOnce(outlineResponse())
      .mockResolvedValueOnce(outlineResponse(policy));
    await expect(
      new CourseClient().learningStructure(courseId, 1, context),
    ).resolves.toEqual({ outline, completionPolicy: policy });
    expect(fetchMock.mock.calls.map(([url]) => url.toString())).toEqual([
      `http://course.test/api/v1/courses/${courseId}/outline`,
      `http://course.test/api/v1/courses/${courseId}/completion-policy`,
    ]);
  });

  it('checks ownership and placement using the authenticated Course APIs', async () => {
    fetchMock
      .mockResolvedValueOnce(reviewsResponse())
      .mockResolvedValueOnce(outlineResponse());

    await expect(
      new CourseClient().requireQuizPlacement(request, context),
    ).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0].toString()).toBe(
      `http://course.test/api/v1/courses/${courseId}/reviews?page=1&limit=1`,
    );
    expect(fetchMock.mock.calls[0][1].headers).toEqual({
      Authorization: context.authorization,
      'X-Request-Id': context.requestId,
    });
  });

  it('rejects a course the instructor does not own', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 403 }));

    await expect(
      new CourseClient().requireQuizPlacement(request, context),
    ).rejects.toMatchObject({
      status: 403,
      response: {
        code: 'NOT_COURSE_OWNER',
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects a lesson that is not in the requested chapter', async () => {
    fetchMock.mockResolvedValueOnce(reviewsResponse()).mockResolvedValueOnce(
      outlineResponse({
        ...outline,
        chapters: [{ ...outline.chapters[0], lessons: [] }],
      }),
    );

    await expect(
      new CourseClient().requireQuizPlacement(request, context),
    ).rejects.toMatchObject({
      status: 422,
      response: {
        code: 'INVALID_LESSON_RELATION',
      },
    });
  });
});
