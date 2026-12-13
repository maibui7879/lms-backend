import { ForbiddenException, HttpException, Injectable } from '@nestjs/common';
import { ERROR_HTTP_STATUS, parseContract } from '@lms/contracts';
import type { CourseLearningStructure, QuizData } from '@lms/contracts';
import type { CourseRequestContext } from './course.client';
import { fetchServiceGet, propagateBusinessError } from './service-http';

type QuizCourse = {
  userId: string;
  courseId: string;
  title: string;
  enrolledAt: string;
  quizReferences: {
    quizId: string;
    assessmentVersion: number;
    chapterTitle: string;
    chapterItemId?: string;
    lessonTitle: string | null;
    itemId?: string;
    locked: boolean;
  }[];
};

@Injectable()
export class LearningClient {
  async quizCourses(userId: string, context: CourseRequestContext) {
    const data = (await this.get(
      '/api/v1/learning/me/dashboard?includeQuizzes=true',
      context,
    )) as { courses: QuizCourse[] };
    if (
      !Array.isArray(data?.courses) ||
      data.courses.some(
        (c) =>
          c.userId !== userId ||
          !Array.isArray(c.quizReferences) ||
          c.quizReferences.some(
            (ref) =>
              typeof ref.locked !== 'boolean' || typeof ref.quizId !== 'string',
          ),
      )
    )
      throw this.error(
        'SERVICE_UNAVAILABLE',
        'Invalid enrolled quiz references',
      );
    return data.courses;
  }

  async requirePrerequisites(
    quiz: QuizData,
    structure: CourseLearningStructure,
    context: CourseRequestContext,
  ): Promise<void> {
    const chapters = structure.outline.chapters.toSorted(
      (a, b) => a.order - b.order,
    );
    const quizId = quiz.id.toLowerCase();
    const chapter = chapters.find((row) =>
      quiz.placement === 'SECTION_END'
        ? row.endSectionQuiz?.quizId.toLowerCase() === quizId &&
          row.endSectionQuiz.assessmentVersion === quiz.assessmentVersion
        : row.lessons.some((lesson) =>
            lesson.items.some(
              (item) =>
                item.type === 'QUIZ' &&
                item.quizId.toLowerCase() === quizId &&
                item.assessmentVersion === quiz.assessmentVersion,
            ),
          ),
    );
    if (!chapter)
      throw this.error(
        'CONTENT_VERSION_MISMATCH',
        'Quiz chapter is absent from course version',
      );

    const access = this.parse(
      'CourseChapterAccessData',
      await this.get(
        `/api/v1/learning/courses/${quiz.courseId}/chapters/access`,
        context,
      ),
    );
    if (
      access.courseId !== quiz.courseId ||
      access.contentVersion !== structure.outline.contentVersion
    )
      throw this.error(
        'CONTENT_VERSION_MISMATCH',
        'Learning course version differs',
      );
    const chapterAccess = access.chapters.find(
      (row) => row.chapterId === chapter.id,
    );
    if (!chapterAccess || chapterAccess.status === 'LOCKED')
      throw new ForbiddenException({
        code: 'PREREQUISITE_NOT_COMPLETED',
        message: 'Complete previous chapter first',
        details: {},
      });

    if (structure.completionPolicy.sequence !== 'SEQUENTIAL') return;
    const required = new Set([
      ...structure.completionPolicy.requiredItemIds,
      ...structure.completionPolicy.chapterPolicies.flatMap(
        (policy) => policy.requiredItemIds,
      ),
    ]);
    const ordered = chapters.flatMap((row) =>
      row.lessons
        .toSorted((a, b) => a.order - b.order)
        .flatMap((lesson) =>
          lesson.items
            .toSorted((a, b) => a.order - b.order)
            .map((item) => ({ item, lessonId: lesson.id, chapterId: row.id })),
        ),
    );
    const target =
      quiz.placement === 'LESSON'
        ? ordered.findIndex(
            ({ item }) =>
              item.type === 'QUIZ' &&
              item.quizId === quiz.id &&
              item.assessmentVersion === quiz.assessmentVersion,
          )
        : ordered.findLastIndex(({ chapterId }) => chapterId === chapter.id) +
          1;
    if (
      target < 0 ||
      (quiz.placement === 'SECTION_END' &&
        (chapter.endSectionQuiz?.quizId.toLowerCase() !== quizId ||
          chapter.endSectionQuiz.assessmentVersion !== quiz.assessmentVersion))
    )
      throw this.error(
        'CONTENT_VERSION_MISMATCH',
        'Quiz is absent from learning structure',
      );
    const previous = ordered
      .slice(0, target)
      .filter(({ item }) => required.has(item.id));
    const lessonIds = [...new Set(previous.map(({ lessonId }) => lessonId))];
    const completed = new Set<string>();
    for (const lessonId of lessonIds) {
      const progress = this.parse(
        'LessonProgressData',
        await this.get(
          `/api/v1/learning/lessons/${lessonId}/progress`,
          context,
        ),
      );
      if (
        progress.courseId !== quiz.courseId ||
        progress.lessonId !== lessonId ||
        progress.contentVersion !== structure.outline.contentVersion
      )
        throw this.error(
          'CONTENT_VERSION_MISMATCH',
          'Learning progress version differs',
        );
      for (const item of progress.items)
        if (item.status === 'COMPLETED') completed.add(item.learningItemId);
    }
    if (previous.some(({ item }) => !completed.has(item.id)))
      throw new ForbiddenException({
        code: 'PREREQUISITE_NOT_COMPLETED',
        message: 'Complete required content before this quiz',
        details: {},
      });
  }

  private async get(
    path: string,
    context: CourseRequestContext,
  ): Promise<unknown> {
    const mock =
      process.env.MOCK_AUTH === 'true' &&
      ['development', 'test'].includes(process.env.NODE_ENV ?? '') &&
      context.mockUser;
    if (!mock && !context.authorization)
      throw this.error(
        'SERVICE_UNAVAILABLE',
        'Learning authorization context is unavailable',
      );
    let response: Response;
    try {
      response = await fetchServiceGet(
        new URL(path, process.env.LEARNING_URL ?? 'http://127.0.0.1:3004'),
        {
          headers: {
            ...(mock
              ? { 'X-Mock-User': context.mockUser! }
              : { Authorization: context.authorization! }),
            'X-Request-Id': context.requestId,
          },
          redirect: 'error',
        },
      );
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError')
        throw this.error('GATEWAY_TIMEOUT', 'Learning service timed out');
      throw this.error(
        'SERVICE_UNAVAILABLE',
        'Learning service is unavailable',
      );
    }
    await propagateBusinessError(response);
    if (response.status === 403)
      throw this.error(
        'PREREQUISITE_NOT_COMPLETED',
        'Learning access is locked',
      );
    if (!response.ok)
      throw this.error(
        'SERVICE_UNAVAILABLE',
        'Learning progress is unavailable',
      );
    try {
      const body = (await response.json()) as {
        data?: unknown;
        meta?: unknown;
      };
      parseContract('ApiMeta', body.meta);
      return body.data;
    } catch {
      throw this.error(
        'SERVICE_UNAVAILABLE',
        'Learning returned an invalid response',
      );
    }
  }

  private error(
    code: keyof typeof ERROR_HTTP_STATUS,
    message: string,
  ): HttpException {
    return new HttpException(
      { code, message, details: {} },
      ERROR_HTTP_STATUS[code],
    );
  }

  private parse<T extends 'CourseChapterAccessData' | 'LessonProgressData'>(
    name: T,
    value: unknown,
  ): ReturnType<typeof parseContract<T>> {
    try {
      return parseContract(name, value);
    } catch {
      throw this.error(
        'SERVICE_UNAVAILABLE',
        'Learning returned invalid progress data',
      );
    }
  }
}
