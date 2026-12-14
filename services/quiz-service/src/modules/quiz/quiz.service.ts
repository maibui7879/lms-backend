import {
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { parseContract } from '@lms/contracts';
import { canLearn } from '@lms/auth';
import type {
  AuthUser,
  CreateQuizRequest,
  InstructorQuizListItemData,
  InstructorQuizQuery,
  PageData,
  QuizData,
  UpdateQuizRequest,
  VersionRequest,
} from '@lms/contracts';
import type { Repository } from 'typeorm';
import { QuizAttempt } from '../quiz-attempt/entities/quiz-attempt.entity';
import { authoringQuestion } from '../quiz-question/quiz-question.service';
import { QuizQuestion } from '../quiz-question/entities/quiz-question.entity';
import type { CourseRequestContext } from '../../integrations/course.client';
import { CourseClient } from '../../integrations/course.client';
import { Quiz } from './entities/quiz.entity';

@Injectable()
export class QuizService {
  constructor(
    @InjectRepository(Quiz)
    private readonly quizzes: Repository<Quiz>,
    private readonly course: CourseClient,
  ) {}

  async listMine(
    query: InstructorQuizQuery & {
      includeLocations?: boolean;
      editor?: boolean;
    },
    user: AuthUser,
    context: CourseRequestContext,
  ): Promise<PageData<InstructorQuizListItemData>> {
    if (user.role !== 'INSTRUCTOR' || user.status !== 'ACTIVE')
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'An active instructor account is required',
        details: {},
      });

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const courseIds = await this.course.managedCourseIds(
      user.id,
      context,
      query.courseId,
    );
    if (courseIds.length === 0) return { items: [], page, limit, total: 0 };
    const conditions = ['quiz.course_id = ANY($1::uuid[])'];
    const parameters: unknown[] = [courseIds];
    if (query.search?.trim()) {
      const search = query.search
        .trim()
        .replace(/[!%_]/g, (character) => `!${character}`);
      parameters.push(`%${search}%`);
      conditions.push(`quiz.title ILIKE $${parameters.length} ESCAPE '!'`);
    }

    const where = conditions.join(' AND ');
    const countRequest = this.quizzes.manager.query<{ total: number }[]>(
      `SELECT count(*)::int AS total FROM quizzes quiz WHERE ${where}`,
      parameters,
    );
    const listParameters = [...parameters, limit, (page - 1) * limit];
    const listRequest = this.quizzes.manager.query<
      {
        id: string;
        title: string;
        courseId: string;
        revisionId: string | null;
        assessmentVersion: number;
        placement: string;
        chapterId: string;
        lessonId: string | null;
        questionCount: number;
        status: string;
        createdAt: Date;
        policy: unknown;
      }[]
    >(
      `SELECT quiz.id,
              quiz.title,
              quiz.course_id AS "courseId",
              ${query.includeLocations || query.editor ? 'quiz.placement,quiz.revision_id AS "revisionId",quiz.assessment_version AS "assessmentVersion",' : ''}
              quiz.chapter_id AS "chapterId",
              quiz.lesson_id AS "lessonId",
              (SELECT count(*)::int
                 FROM quiz_questions question
                WHERE question.quiz_id = quiz.id) AS "questionCount",
              quiz.status,
              quiz.created_at AS "createdAt",
              quiz.policy
         FROM quizzes quiz
        WHERE ${where}
        ORDER BY quiz.created_at DESC, quiz.id ASC
        LIMIT $${parameters.length + 1}
       OFFSET $${parameters.length + 2}`,
      listParameters,
    );

    const [[countResult], rows] = await Promise.all([
      countRequest,
      listRequest,
    ]);
    const total = countResult?.total;
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0)
      throw new InternalServerErrorException({
        code: 'INTERNAL_ERROR',
        message: 'Invalid quiz list count result',
        details: {},
      });

    const locations = query.includeLocations
      ? await this.course.quizLocations(rows, context)
      : undefined;
    return {
      items: rows.map((row) => ({
        ...parseContract('InstructorQuizListItemData', {
          id: row.id,
          title: row.title,
          courseId: row.courseId,
          chapterId: row.chapterId,
          lessonId: row.lessonId,
          questionCount: row.questionCount,
          status: row.status,
          createdAt: row.createdAt.toISOString(),
          policy: row.policy,
        }),
        ...(query.editor && {
          placement: row.placement,
          assessmentVersion: row.assessmentVersion,
        }),
        ...(locations && {
          location: { ...locations.get(row.id), revisionId: row.revisionId },
        }),
      })),
      page,
      limit,
      total,
    };
  }

  private async readQuiz(id: string, user: AuthUser): Promise<QuizData> {
    if (user.status !== 'ACTIVE')
      throw new ForbiddenException({
        code: 'ACCOUNT_INACTIVE',
        message: 'An active account is required',
        details: {},
      });
    const quiz = await this.quizzes.findOneBy({ id });
    if (!quiz)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Quiz was not found',
        details: {},
      });
    return parseContract('QuizData', {
      id: quiz.id,
      courseId: quiz.courseId,
      ...(quiz.revisionId ? { revisionId: quiz.revisionId } : {}),
      chapterId: quiz.chapterId,
      lessonId: quiz.lessonId,
      placement: quiz.placement,
      title: quiz.title,
      policy: quiz.policy,
      instructorId: quiz.instructorId,
      status: quiz.status,
      assessmentVersion: quiz.assessmentVersion,
      version: quiz.version,
    });
  }

  async editor(id: string, user: AuthUser, context: CourseRequestContext) {
    const quiz = await this.readQuiz(id, user);
    if (
      user.role !== 'INSTRUCTOR' ||
      quiz.instructorId.toLowerCase() !== user.id.toLowerCase()
    )
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Quiz ownership required',
        details: {},
      });
    // Same access as the question list: only return data after Course confirms ownership.
    const [authoring, rows] = await Promise.all([
      this.course.quizEditor(quiz, context),
      this.quizzes.manager.getRepository(QuizQuestion).find({
        where: { quizId: quiz.id },
        order: { sortOrder: 'ASC', id: 'ASC' },
        take: 101,
      }),
    ]);
    // Larger quizzes keep the paginated loader; never present a truncated list.
    return {
      quiz,
      authoring,
      ...(rows.length <= 100 && { questions: rows.map(authoringQuestion) }),
    };
  }

  async get(
    id: string,
    user: AuthUser,
    context: CourseRequestContext,
  ): Promise<QuizData> {
    const data = await this.readQuiz(id, user);
    if (
      user.role === 'ADMIN' ||
      (user.role === 'INSTRUCTOR' &&
        data.instructorId.toLowerCase() === user.id.toLowerCase())
    ) {
      await this.course.requirePreviewAccess(
        data.courseId,
        context,
        user.role === 'ADMIN',
      );
      return data;
    }
    if (!canLearn(user))
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Course ownership or learner enrollment is required',
        details: {},
      });
    if (data.status !== 'PUBLISHED')
      throw new ConflictException({
        code: 'QUIZ_NOT_AVAILABLE',
        message: 'Quiz is not published',
        details: {},
      });
    await this.course.requireLearnerQuizAccess(data, user.id, context);
    return data;
  }

  async publish(
    id: string,
    body: VersionRequest,
    user: AuthUser,
    context: CourseRequestContext,
  ): Promise<QuizData> {
    if (user.role !== 'INSTRUCTOR' || user.status !== 'ACTIVE')
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'An active instructor account is required',
        details: {},
      });
    const quiz = await this.quizzes.findOneBy({ id });
    if (!quiz)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Quiz was not found',
        details: {},
      });
    if (quiz.instructorId !== user.id)
      throw new ForbiddenException({
        code: 'NOT_COURSE_OWNER',
        message: 'Course ownership is required',
        details: {},
      });
    await this.course.requireQuizPlacement(
      {
        courseId: quiz.courseId,
        ...(quiz.revisionId ? { revisionId: quiz.revisionId } : {}),
        chapterId: quiz.chapterId,
        lessonId: quiz.lessonId,
        placement: quiz.placement,
        title: quiz.title,
        policy: quiz.policy,
      } as CreateQuizRequest,
      context,
    );
    if (quiz.status !== 'DRAFT')
      throw new ConflictException({
        code: 'INVALID_QUIZ_TRANSITION',
        message: 'Only draft quizzes can be published',
        details: {},
      });
    if (quiz.version !== body.expectedVersion)
      throw new ConflictException({
        code: 'VERSION_CONFLICT',
        message: 'Quiz version has changed',
        details: {},
      });

    const validPolicy = parseContract('QuizPolicy', quiz.policy);
    if (
      validPolicy.quizType === 'PRACTICE' &&
      validPolicy.requiredForCompletion
    )
      throw new UnprocessableEntityException({
        code: 'INVALID_QUIZ_POLICY',
        message: 'Practice quiz cannot be required for completion',
        details: {},
      });
    await this.course.requirePublishReference(
      {
        ...({
          courseId: quiz.courseId,
          ...(quiz.revisionId ? { revisionId: quiz.revisionId } : {}),
          chapterId: quiz.chapterId,
          lessonId: quiz.lessonId,
          placement: quiz.placement,
          title: quiz.title,
          policy: quiz.policy,
        } as CreateQuizRequest),
        id,
        assessmentVersion: quiz.assessmentVersion,
      },
      context,
    );

    const published = await this.quizzes.manager.transaction(
      async (manager) => {
        const lockedQuiz = await manager
          .getRepository(Quiz)
          .findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
        if (!lockedQuiz || lockedQuiz.status !== 'DRAFT')
          throw new ConflictException({
            code: 'INVALID_QUIZ_TRANSITION',
            message: 'Quiz is no longer a draft',
            details: {},
          });
        if (lockedQuiz.version !== body.expectedVersion)
          throw new ConflictException({
            code: 'VERSION_CONFLICT',
            message: 'Quiz version has changed',
            details: {},
          });
        const questions = await manager
          .getRepository(QuizQuestion)
          .findBy({ quizId: id });
        const total = questions.reduce(
          (sum, question) => sum + Number(question.points),
          0,
        );
        if (!questions.length || !Number.isFinite(total) || total <= 0)
          throw new UnprocessableEntityException({
            code: 'INVALID_QUIZ_POLICY',
            message: 'Quiz needs questions with positive total points',
            details: {},
          });
        for (const question of questions) {
          const choiceIds = question.choices.map((choice) =>
            choice.id.toLowerCase(),
          );
          const correctIds = question.correctChoiceIds.map((choiceId) =>
            choiceId.toLowerCase(),
          );
          if (
            question.choices.length < 2 ||
            new Set(choiceIds).size !== choiceIds.length ||
            !correctIds.length ||
            new Set(correctIds).size !== correctIds.length ||
            correctIds.some((choiceId) => !choiceIds.includes(choiceId)) ||
            (question.type === 'SINGLE_CHOICE' && correctIds.length !== 1) ||
            !Number.isFinite(Number(question.points)) ||
            Number(question.points) <= 0
          )
            throw new UnprocessableEntityException({
              code: 'INVALID_QUIZ_POLICY',
              message: 'Quiz contains an invalid question',
              details: {},
            });
        }
        lockedQuiz.status = 'PUBLISHED';
        lockedQuiz.version += 1;
        return manager.getRepository(Quiz).save(lockedQuiz);
      },
    );
    return parseContract('QuizData', {
      id: published.id,
      courseId: published.courseId,
      ...(published.revisionId ? { revisionId: published.revisionId } : {}),
      chapterId: published.chapterId,
      lessonId: published.lessonId,
      placement: published.placement,
      title: published.title,
      policy: published.policy,
      instructorId: published.instructorId,
      status: published.status,
      assessmentVersion: published.assessmentVersion,
      version: published.version,
    });
  }

  async archive(
    id: string,
    body: VersionRequest,
    user: AuthUser,
    context: CourseRequestContext,
  ): Promise<QuizData> {
    if (user.role !== 'INSTRUCTOR' || user.status !== 'ACTIVE')
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'An active instructor account is required',
        details: {},
      });
    const quiz = await this.quizzes.findOneBy({ id });
    if (!quiz)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Quiz was not found',
        details: {},
      });
    if (quiz.instructorId.toLowerCase() !== user.id.toLowerCase())
      throw new ForbiddenException({
        code: 'NOT_COURSE_OWNER',
        message: 'Course ownership is required',
        details: {},
      });
    if (quiz.status !== 'PUBLISHED')
      throw new ConflictException({
        code: 'INVALID_QUIZ_TRANSITION',
        message: 'Only published quizzes can be archived',
        details: {},
      });
    if (quiz.version !== body.expectedVersion)
      throw new ConflictException({
        code: 'VERSION_CONFLICT',
        message: 'Quiz version has changed',
        details: {},
      });
    await this.course.requirePreviewAccess(quiz.courseId, context);

    const archived = await this.quizzes.manager.transaction(async (manager) => {
      const quizzes = manager.getRepository(Quiz);
      const lockedQuiz = await quizzes.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedQuiz || lockedQuiz.status !== 'PUBLISHED')
        throw new ConflictException({
          code: 'INVALID_QUIZ_TRANSITION',
          message: 'Quiz is no longer published',
          details: {},
        });
      if (lockedQuiz.version !== body.expectedVersion)
        throw new ConflictException({
          code: 'VERSION_CONFLICT',
          message: 'Quiz version has changed',
          details: {},
        });
      lockedQuiz.status = 'ARCHIVED';
      lockedQuiz.version += 1;
      return quizzes.save(lockedQuiz);
    });
    return parseContract('QuizData', {
      id: archived.id,
      courseId: archived.courseId,
      ...(archived.revisionId ? { revisionId: archived.revisionId } : {}),
      chapterId: archived.chapterId,
      lessonId: archived.lessonId,
      placement: archived.placement,
      title: archived.title,
      policy: archived.policy,
      instructorId: archived.instructorId,
      status: archived.status,
      assessmentVersion: archived.assessmentVersion,
      version: archived.version,
    });
  }

  async remove(
    id: string,
    body: VersionRequest,
    user: AuthUser,
    context: CourseRequestContext,
  ): Promise<void> {
    if (user.role !== 'INSTRUCTOR' || user.status !== 'ACTIVE')
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'An active instructor account is required',
        details: {},
      });
    const quiz = await this.quizzes.findOneBy({ id });
    if (!quiz)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Quiz was not found',
        details: {},
      });
    if (quiz.instructorId !== user.id)
      throw new ForbiddenException({
        code: 'NOT_COURSE_OWNER',
        message: 'Course ownership is required',
        details: {},
      });
    await this.course.requireQuizPlacement(
      {
        courseId: quiz.courseId,
        ...(quiz.revisionId ? { revisionId: quiz.revisionId } : {}),
        chapterId: quiz.chapterId,
        lessonId: quiz.lessonId,
        placement: quiz.placement,
        title: quiz.title,
        policy: quiz.policy,
      } as CreateQuizRequest,
      context,
    );
    if (quiz.status !== 'DRAFT')
      throw new ConflictException({
        code: 'INVALID_QUIZ_TRANSITION',
        message: 'Only draft quizzes can be deleted',
        details: {},
      });
    if (quiz.version !== body.expectedVersion)
      throw new ConflictException({
        code: 'VERSION_CONFLICT',
        message: 'Quiz version has changed',
        details: {},
      });
    if (
      await this.course.hasQuizReference(
        id,
        quiz.courseId,
        context,
        quiz.revisionId,
      )
    )
      throw new ConflictException({
        code: 'CONTENT_NOT_EMPTY',
        message: 'Quiz is still referenced by Course',
        details: {},
      });

    await this.quizzes.manager.transaction(async (manager) => {
      const lockedQuiz = await manager
        .getRepository(Quiz)
        .findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!lockedQuiz || lockedQuiz.status !== 'DRAFT')
        throw new ConflictException({
          code: 'INVALID_QUIZ_TRANSITION',
          message: 'Quiz is no longer a draft',
          details: {},
        });
      if (lockedQuiz.version !== body.expectedVersion)
        throw new ConflictException({
          code: 'VERSION_CONFLICT',
          message: 'Quiz version has changed',
          details: {},
        });
      if (await manager.getRepository(QuizAttempt).existsBy({ quizId: id }))
        throw new ConflictException({
          code: 'CONTENT_NOT_EMPTY',
          message: 'Quiz has attempt history',
          details: {},
        });
      await manager.getRepository(QuizQuestion).delete({ quizId: id });
      const result = await manager
        .getRepository(Quiz)
        .delete({ id, status: 'DRAFT', version: body.expectedVersion });
      if (result.affected !== 1)
        throw new ConflictException({
          code: 'VERSION_CONFLICT',
          message: 'Quiz changed while deleting',
          details: {},
        });
    });
  }

  async create(
    request: CreateQuizRequest,
    user: AuthUser,
    context: CourseRequestContext,
  ): Promise<QuizData> {
    if (user.role !== 'INSTRUCTOR' || user.status !== 'ACTIVE')
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'An active instructor account is required',
        details: {},
      });

    await this.course.requireQuizPlacement(request, context);

    const quiz = await this.quizzes.save(
      this.quizzes.create({
        ...request,
        instructorId: user.id,
        status: 'DRAFT',
        assessmentVersion: 1,
        version: 1,
      }),
    );

    return parseContract('QuizData', {
      id: quiz.id,
      courseId: quiz.courseId,
      ...(quiz.revisionId ? { revisionId: quiz.revisionId } : {}),
      chapterId: quiz.chapterId,
      lessonId: quiz.lessonId,
      title: quiz.title,
      policy: quiz.policy,
      placement: quiz.placement,
      instructorId: quiz.instructorId,
      status: quiz.status,
      assessmentVersion: quiz.assessmentVersion,
      version: quiz.version,
    });
  }

  async update(
    id: string,
    change: UpdateQuizRequest,
    user: AuthUser,
    context: CourseRequestContext,
  ): Promise<QuizData> {
    if (user.role !== 'INSTRUCTOR' || user.status !== 'ACTIVE')
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'An active instructor account is required',
        details: {},
      });

    const quiz = await this.quizzes.findOneBy({ id });
    if (!quiz)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Quiz was not found',
        details: {},
      });
    if (quiz.instructorId !== user.id)
      throw new ForbiddenException({
        code: 'NOT_COURSE_OWNER',
        message: 'Course ownership is required',
        details: {},
      });

    await this.course.requireQuizPlacement(
      {
        courseId: quiz.courseId,
        ...(quiz.revisionId ? { revisionId: quiz.revisionId } : {}),
        chapterId: quiz.chapterId,
        lessonId: quiz.lessonId,
        placement: quiz.placement,
        title: quiz.title,
        policy: quiz.policy,
      } as CreateQuizRequest,
      context,
    );

    if (quiz.status !== 'DRAFT')
      throw new ConflictException({
        code: 'INVALID_QUIZ_TRANSITION',
        message: 'Only draft quizzes can be updated',
        details: {},
      });
    if (quiz.version !== change.expectedVersion)
      throw new ConflictException({
        code: 'VERSION_CONFLICT',
        message: 'Quiz version has changed',
        details: {},
      });

    const title = change.title ?? quiz.title;
    const policy = change.policy ?? quiz.policy;
    parseContract('CreateQuizRequest', {
      courseId: quiz.courseId,
      ...(quiz.revisionId ? { revisionId: quiz.revisionId } : {}),
      chapterId: quiz.chapterId,
      lessonId: quiz.lessonId,
      placement: quiz.placement,
      title,
      policy,
    });

    const result = await this.quizzes
      .createQueryBuilder()
      .update(Quiz)
      .set({ title, policy, version: quiz.version + 1 })
      .where('id = :id AND status = :status AND version = :version', {
        id,
        status: 'DRAFT',
        version: change.expectedVersion,
      })
      .returning('*')
      .execute();
    if (!result.affected) {
      const current = await this.quizzes.findOneBy({ id });
      throw new ConflictException({
        code:
          current?.status === 'DRAFT'
            ? 'VERSION_CONFLICT'
            : 'INVALID_QUIZ_TRANSITION',
        message: 'Quiz changed while updating',
        details: {},
      });
    }
    const updated = this.quizzes.create(result.raw[0] as Quiz);
    return parseContract('QuizData', {
      id: updated.id,
      courseId: quiz.courseId,
      ...(quiz.revisionId ? { revisionId: quiz.revisionId } : {}),
      chapterId: quiz.chapterId,
      lessonId: quiz.lessonId,
      placement: quiz.placement,
      instructorId: quiz.instructorId,
      title,
      policy,
      status: 'DRAFT',
      assessmentVersion: quiz.assessmentVersion,
      version: quiz.version + 1,
    });
  }
}
