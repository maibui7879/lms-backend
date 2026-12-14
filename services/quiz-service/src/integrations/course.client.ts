import { HttpException, Injectable } from '@nestjs/common';
import { ERROR_HTTP_STATUS, parseContract } from '@lms/contracts';
import { createInternalServiceToken } from '../common/auth/identity-service-token';
import { fetchServiceGet, propagateBusinessError } from './service-http';
import type {
  CourseOutlineData,
  QuizData,
  CourseAccessData,
  CourseLearningStructure,
  CreateQuizRequest,
  DomainErrorCode,
} from '@lms/contracts';

export interface CourseRequestContext {
  authorization?: string;
  mockUser?: string;
  requestId: string;
}

@Injectable()
export class CourseClient {
  /** Course Service is the authority for the current course owner. */
  async quizLocations(
    rows: {
      id: string;
      courseId: string;
      revisionId: string | null;
      chapterId: string;
      lessonId: string | null;
      assessmentVersion: number;
    }[],
    context: CourseRequestContext,
  ) {
    const locations = new Map<
      string,
      {
        courseTitle: string;
        chapterTitle: string | null;
        lessonTitle: string | null;
      }
    >();
    for (let start = 0; start < rows.length; start += 20) {
      const page = rows.slice(start, start + 20);
      const refs = page
        .map((r) =>
          [
            r.id,
            r.courseId,
            r.revisionId,
            r.chapterId,
            r.lessonId,
            r.assessmentVersion,
          ].join(':'),
        )
        .join(',');
      const data = await this.get(
        '/api/v1/instructor/quiz-locations?refs=' + encodeURIComponent(refs),
        context,
        'NOT_COURSE_OWNER',
      );
      if (!Array.isArray(data) || data.length !== page.length)
        throw this.domainError(
          'SERVICE_UNAVAILABLE',
          'Incomplete quiz locations',
        );
      for (const { id, courseTitle, chapterTitle, lessonTitle } of data) {
        if (
          !page.some((r) => r.id === id) ||
          locations.has(id) ||
          typeof courseTitle !== 'string' ||
          (chapterTitle !== null && typeof chapterTitle !== 'string') ||
          (lessonTitle !== null && typeof lessonTitle !== 'string')
        )
          throw this.domainError(
            'SERVICE_UNAVAILABLE',
            'Invalid quiz location',
          );
        locations.set(id, { courseTitle, chapterTitle, lessonTitle });
      }
    }
    return locations;
  }

  async managedCourseIds(
    userId: string,
    context: CourseRequestContext,
    courseId?: string,
  ): Promise<string[]> {
    const parseOwnedCourse = (raw: unknown) => {
      try {
        const course = parseContract('CourseData', raw);
        if (course.instructorId.toLowerCase() !== userId.toLowerCase())
          throw new Error('Course belongs to another instructor');
        return course.id.toLowerCase();
      } catch {
        throw this.domainError(
          'SERVICE_UNAVAILABLE',
          'Course returned invalid ownership data',
        );
      }
    };

    if (courseId) {
      const id = parseOwnedCourse(
        await this.get(
          `/api/v1/instructor/courses/${courseId}`,
          context,
          'NOT_COURSE_OWNER',
        ),
      );
      if (id !== courseId.toLowerCase())
        throw this.domainError(
          'SERVICE_UNAVAILABLE',
          'Course returned a different course',
        );
      return [id];
    }

    const ids = new Set<string>();
    const limit = 100;
    for (let page = 1; ; page++) {
      const raw = await this.get(
        `/api/v1/instructor/courses?page=${page}&limit=${limit}`,
        context,
        'NOT_COURSE_OWNER',
      );
      if (!raw || typeof raw !== 'object')
        throw this.domainError('SERVICE_UNAVAILABLE', 'Invalid course list');
      const data = raw as Record<string, unknown>;
      if (
        data.page !== page ||
        data.limit !== limit ||
        typeof data.total !== 'number' ||
        !Number.isSafeInteger(data.total) ||
        data.total < 0 ||
        !Array.isArray(data.items) ||
        data.items.length !==
          Math.min(limit, Math.max(0, data.total - (page - 1) * limit))
      )
        throw this.domainError('SERVICE_UNAVAILABLE', 'Invalid course list');
      for (const item of data.items) ids.add(parseOwnedCourse(item));
      if (page * limit >= data.total) return [...ids];
    }
  }

  async requireLearnerCourseAccess(
    courseId: string,
    userId: string,
    context: CourseRequestContext,
    startedAt?: Date,
  ): Promise<Extract<CourseAccessData, { allowed: true }>> {
    const local = ['development', 'test'].includes(process.env.NODE_ENV ?? '');
    const token = local
      ? process.env.COURSE_SERVICE_TOKEN?.trim()
      : createInternalServiceToken(
          process.env.COURSE_INTERNAL_JWT_PRIVATE_KEY,
          'course-service',
          'checkCourseAccess',
        );
    if (!token)
      throw this.domainError(
        'SERVICE_UNAVAILABLE',
        'Course service credential is not configured',
      );
    const query = new URLSearchParams({ userId, courseId });
    const rawAccess = await this.get(
      `/api/v1/internal/courses/access?${query}`,
      {
        authorization: `Bearer ${token}`,
        requestId: context.requestId,
      },
      'FORBIDDEN',
    );
    let access;
    try {
      access = parseContract('CourseAccessData', rawAccess);
    } catch {
      throw this.domainError(
        'SERVICE_UNAVAILABLE',
        'Course returned invalid access data',
      );
    }
    if (!access.allowed) {
      const code =
        access.reason === 'COURSE_NOT_PUBLISHED'
          ? 'QUIZ_NOT_AVAILABLE'
          : access.reason;
      throw this.domainError(
        code,
        'Course access is required to view this quiz',
      );
    }
    if (
      startedAt &&
      access.enrolledAt &&
      startedAt.getTime() < Date.parse(access.enrolledAt)
    )
      throw this.domainError(
        'ENROLLMENT_REQUIRED',
        'Attempt belongs to an earlier enrollment',
      );
    return access;
  }

  async requireLearnerQuizAccess(
    quiz: CreateQuizRequest & { id: string; assessmentVersion: number },
    userId: string,
    context: CourseRequestContext,
  ): Promise<Extract<CourseAccessData, { allowed: true }>> {
    const access = await this.requireLearnerCourseAccess(
      quiz.courseId,
      userId,
      context,
    );
    const outline = this.parseOutline(
      await this.get(
        `/api/v1/courses/${quiz.courseId}/outline`,
        context,
        'FORBIDDEN',
      ),
      quiz.courseId,
    );
    if (outline.contentVersion !== access.contentVersion)
      throw this.domainError(
        'CONTENT_VERSION_MISMATCH',
        'Course outline does not match the enrollment version',
      );
    const quizId = quiz.id.toLowerCase();
    const reference =
      quiz.placement === 'SECTION_END'
        ? outline.chapters
            .map((chapter) => chapter.endSectionQuiz)
            .find((item) => item?.quizId.toLowerCase() === quizId)
        : outline.chapters
            .flatMap((chapter) => chapter.lessons)
            .flatMap((lesson) => lesson.items)
            .find(
              (item) =>
                item.type === 'QUIZ' && item.quizId.toLowerCase() === quizId,
            );
    if (
      !reference ||
      !('quizId' in reference) ||
      reference.quizId.toLowerCase() !== quizId ||
      reference.assessmentVersion !== quiz.assessmentVersion
    )
      throw this.domainError(
        'QUIZ_NOT_AVAILABLE',
        'Quiz is not available in this course content',
      );
    return access;
  }

  async learningStructure(
    courseId: string,
    contentVersion: number,
    context: CourseRequestContext,
  ): Promise<CourseLearningStructure> {
    const outline = this.parseOutline(
      await this.get(
        `/api/v1/courses/${courseId}/outline`,
        context,
        'FORBIDDEN',
      ),
      courseId,
    );
    let policy: CourseLearningStructure['completionPolicy'];
    try {
      policy = parseContract(
        'CourseCompletionPolicy',
        await this.get(
          `/api/v1/courses/${courseId}/completion-policy`,
          context,
          'FORBIDDEN',
        ),
      );
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw this.domainError(
        'SERVICE_UNAVAILABLE',
        'Course returned invalid completion policy',
      );
    }
    if (
      outline.contentVersion !== contentVersion ||
      policy.courseId !== courseId ||
      policy.contentVersion !== contentVersion
    )
      throw this.domainError(
        'CONTENT_VERSION_MISMATCH',
        'Course content or policy differs from enrollment version',
      );
    return { outline, completionPolicy: policy };
  }

  async requirePreviewAccess(
    courseId: string,
    context: CourseRequestContext,
    admin = false,
  ): Promise<void> {
    if (admin) {
      this.parseOutline(
        await this.get(
          `/api/v1/courses/${courseId}/outline`,
          context,
          'FORBIDDEN',
        ),
        courseId,
      );
      return;
    }
    this.assertOwnerReviewPage(
      await this.get(
        `/api/v1/courses/${courseId}/reviews?page=1&limit=1`,
        context,
        'NOT_COURSE_OWNER',
      ),
      courseId,
    );
  }

  async requireQuizPlacement(
    request: CreateQuizRequest,
    context: CourseRequestContext,
    requireEditable = true,
  ): Promise<void> {
    this.assertOwnerReviewPage(
      await this.get(
        `/api/v1/courses/${request.courseId}/reviews?page=1&limit=1`,
        context,
        'NOT_COURSE_OWNER',
      ),
      request.courseId,
    );

    const outline = await this.authoringOutline(
      request.courseId,
      request.revisionId,
      context,
      requireEditable,
    );
    const chapter = outline.chapters.find(
      (item) => item.id.toLowerCase() === request.chapterId.toLowerCase(),
    );

    if (
      !chapter ||
      chapter.courseId.toLowerCase() !== request.courseId.toLowerCase()
    )
      throw this.domainError(
        'INVALID_LESSON_RELATION',
        'Chapter does not belong to the requested course',
      );

    if (
      request.placement === 'LESSON' &&
      !chapter.lessons.some(
        (lesson) =>
          lesson.id.toLowerCase() === request.lessonId.toLowerCase() &&
          lesson.chapterId.toLowerCase() === request.chapterId.toLowerCase() &&
          lesson.courseId.toLowerCase() === request.courseId.toLowerCase(),
      )
    )
      throw this.domainError(
        'INVALID_LESSON_RELATION',
        'Lesson does not belong to the requested chapter',
      );
  }

  async hasQuizReference(
    quizId: string,
    courseId: string,
    context: CourseRequestContext,
    revisionId?: string | null,
  ): Promise<boolean> {
    const outline = await this.authoringOutline(
      courseId,
      revisionId,
      context,
      false,
    );
    return outline.chapters.some(
      (chapter) =>
        chapter.endSectionQuiz?.quizId.toLowerCase() === quizId.toLowerCase() ||
        chapter.lessons.some((lesson) =>
          lesson.items.some(
            (item) =>
              item.type === 'QUIZ' &&
              item.quizId.toLowerCase() === quizId.toLowerCase(),
          ),
        ),
    );
  }

  async requirePublishReference(
    quiz: CreateQuizRequest & { id: string; assessmentVersion: number },
    context: CourseRequestContext,
  ): Promise<void> {
    const outline = await this.authoringOutline(
      quiz.courseId,
      quiz.revisionId,
      context,
      true,
    );
    const quizId = quiz.id.toLowerCase();
    const endSectionReference = outline.chapters
      .map((chapter) => chapter.endSectionQuiz)
      .find((item) => item?.quizId.toLowerCase() === quizId);
    const lessonReference = outline.chapters
      .flatMap((chapter) => chapter.lessons)
      .flatMap((lesson) => lesson.items)
      .find(
        (item) => item.type === 'QUIZ' && item.quizId.toLowerCase() === quizId,
      );
    const matches =
      quiz.placement === 'SECTION_END'
        ? endSectionReference?.assessmentVersion === quiz.assessmentVersion &&
          endSectionReference.passingScorePercent ===
            quiz.policy.passingScorePercent
        : lessonReference?.type === 'QUIZ' &&
          lessonReference.assessmentVersion === quiz.assessmentVersion;
    if (!matches)
      throw this.domainError(
        'CONTENT_VERSION_MISMATCH',
        'Course does not reference this quiz assessment version',
      );
  }

  async quizEditor(quiz: QuizData, context: CourseRequestContext) {
    const { courseId, revisionId } = quiz;
    const query = revisionId
      ? '&revisionId=' + encodeURIComponent(revisionId)
      : '';
    const raw = (await this.get(
      '/api/v1/instructor/courses/' + courseId + '?editor=true' + query,
      context,
      'NOT_COURSE_OWNER',
    )) as Record<string, unknown>;
    try {
      const course = parseContract('CourseData', raw.course);
      if (course.id !== courseId || course.instructorId !== quiz.instructorId)
        throw this.domainError('NOT_COURSE_OWNER', 'Course ownership required');
      // A base Quiz refers to the live outline even if Course selected a pending draft.
      if (!revisionId && raw.revision)
        return {
          course,
          revision: null,
          outline: await this.authoringOutline(courseId, null, context, false),
        };
      const revision = revisionId
        ? parseContract('CourseRevisionData', raw.revision)
        : null;
      const outline = this.parseOutline(raw.outline, courseId);
      if (
        revision &&
        (revision.courseId !== courseId ||
          revision.id !== revisionId ||
          outline.revisionId !== revisionId)
      )
        throw this.domainError(
          'CONTENT_VERSION_MISMATCH',
          'Unexpected course revision',
        );
      return { course, revision, outline };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw this.domainError(
        'SERVICE_UNAVAILABLE',
        'Invalid course editor data',
      );
    }
  }

  private async authoringOutline(
    courseId: string,
    revisionId: string | null | undefined,
    context: CourseRequestContext,
    requireEditable: boolean,
  ): Promise<CourseOutlineData> {
    if (!revisionId)
      return this.parseOutline(
        await this.get(
          `/api/v1/courses/${courseId}/outline`,
          context,
          'NOT_COURSE_OWNER',
        ),
        courseId,
      );
    let revision;
    try {
      revision = parseContract(
        'CourseRevisionData',
        await this.get(
          `/api/v1/course-revisions/${revisionId}`,
          context,
          'NOT_COURSE_OWNER',
        ),
      );
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw this.domainError(
        'SERVICE_UNAVAILABLE',
        'Course returned an invalid revision',
      );
    }
    if (
      revision.id.toLowerCase() !== revisionId.toLowerCase() ||
      revision.courseId.toLowerCase() !== courseId.toLowerCase()
    )
      throw this.domainError(
        'CONTENT_VERSION_MISMATCH',
        'Revision does not belong to the requested course',
      );
    if (requireEditable && !['DRAFT', 'REJECTED'].includes(revision.status))
      throw this.domainError(
        'REVISION_CONFLICT',
        'Quiz authoring requires a draft or rejected course revision',
      );
    const outline = this.parseOutline(
      await this.get(
        `/api/v1/course-revisions/${revisionId}/outline`,
        context,
        'NOT_COURSE_OWNER',
      ),
      courseId,
    );
    if (
      outline.revisionId.toLowerCase() !== revisionId.toLowerCase() ||
      outline.chapters.some(
        (chapter) =>
          chapter.revisionId.toLowerCase() !== revisionId.toLowerCase() ||
          chapter.lessons.some(
            (lesson) =>
              lesson.revisionId.toLowerCase() !== revisionId.toLowerCase(),
          ),
      )
    )
      throw this.domainError(
        'CONTENT_VERSION_MISMATCH',
        'Course returned content outside the requested revision',
      );
    return outline;
  }

  private async get(
    path: string,
    context: CourseRequestContext,
    forbiddenCode: 'NOT_COURSE_OWNER' | 'FORBIDDEN',
  ): Promise<unknown> {
    let response: Response;
    try {
      const url = new URL(
        path,
        process.env.COURSE_URL ?? 'http://127.0.0.1:3002',
      );
      const useMockUser =
        process.env.MOCK_AUTH === 'true' &&
        typeof context.mockUser === 'string';
      const authorization = useMockUser ? undefined : context.authorization;
      if (!authorization && !useMockUser)
        throw this.domainError(
          'SERVICE_UNAVAILABLE',
          'Course authorization context is unavailable',
        );

      response = await fetchServiceGet(url, {
        headers: {
          ...(authorization ? { Authorization: authorization } : {}),
          ...(useMockUser ? { 'X-Mock-User': context.mockUser! } : {}),
          'X-Request-Id': context.requestId,
        },
        redirect: 'error',
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (error instanceof Error && error.name === 'TimeoutError')
        throw this.domainError('GATEWAY_TIMEOUT', 'Course service timed out');
      throw this.domainError(
        'SERVICE_UNAVAILABLE',
        'Course service is unavailable',
      );
    }

    await propagateBusinessError(response);
    if (response.status === 401)
      throw this.domainError(
        'UNAUTHORIZED',
        'Course rejected user credentials',
      );
    if (response.status === 403)
      throw this.domainError(
        forbiddenCode,
        'Course ownership is required to create a quiz',
      );
    if (response.status === 404)
      throw this.domainError('NOT_FOUND', 'Course was not found');
    if (!response.ok)
      throw this.domainError(
        'SERVICE_UNAVAILABLE',
        'Course service is unavailable',
      );

    try {
      const body: unknown = await response.json();
      if (
        !body ||
        typeof body !== 'object' ||
        !('data' in body) ||
        !('meta' in body)
      )
        throw new Error('Invalid Course response');
      parseContract('ApiMeta', body.meta);
      return body.data;
    } catch {
      throw this.domainError(
        'SERVICE_UNAVAILABLE',
        'Course returned an invalid response',
      );
    }
  }

  private parseOutline(data: unknown, courseId: string): CourseOutlineData {
    try {
      const outline = parseContract('CourseOutlineData', data);
      if (outline.courseId.toLowerCase() !== courseId.toLowerCase())
        throw new Error('Course returned a different course outline');
      return outline;
    } catch {
      throw this.domainError(
        'SERVICE_UNAVAILABLE',
        'Course returned an invalid outline',
      );
    }
  }

  private assertOwnerReviewPage(data: unknown, courseId: string): void {
    try {
      if (!data || typeof data !== 'object')
        throw new Error('Invalid Course review page');
      const page = data as Record<string, unknown>;
      if (
        page.page !== 1 ||
        page.limit !== 1 ||
        typeof page.total !== 'number' ||
        !Number.isSafeInteger(page.total) ||
        page.total < 0 ||
        !Array.isArray(page.items) ||
        page.items.length !== Math.min(page.total, 1)
      )
        throw new Error('Invalid Course review page');

      for (const item of page.items) {
        const review = parseContract('CourseReviewData', item);
        if (review.courseId.toLowerCase() !== courseId.toLowerCase())
          throw new Error('Course returned a review for another course');
      }
    } catch {
      throw this.domainError(
        'SERVICE_UNAVAILABLE',
        'Course returned an invalid ownership response',
      );
    }
  }

  private domainError(code: DomainErrorCode, message: string): HttpException {
    return new HttpException(
      { code, message, details: {} },
      ERROR_HTTP_STATUS[code],
    );
  }
}
