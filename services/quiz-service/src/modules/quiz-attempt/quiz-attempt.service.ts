import {
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomInt } from 'node:crypto';
import { parseContract } from '@lms/contracts';
import { canLearn } from '@lms/auth';
import type {
  ApiResponse,
  AttemptQuery,
  AuthUser,
  PageData,
  QuestionDeliveryDTO,
  QuizData,
  QuizAttemptData,
  QuizAttemptSummaryData,
  QuizResultV2Data,
  QuizReviewData,
  SaveAnswersRequest,
  SubmitAttemptRequest,
  StartAttemptData,
  StartAttemptRequest,
} from '@lms/contracts';
import type { Repository } from 'typeorm';
import { In, MoreThanOrEqual } from 'typeorm';
import { IdempotencyKey } from '../../infrastructure/idempotency/idempotency-key.entity';
import {
  CourseClient,
  type CourseRequestContext,
} from '../../integrations/course.client';
import { LearningClient } from '../../integrations/learning.client';
import { QuizQuestion } from '../quiz-question/entities/quiz-question.entity';
import { Quiz } from '../quiz/entities/quiz.entity';
import { QuizAttempt } from './entities/quiz-attempt.entity';
import { AttemptAnswer } from './entities/attempt-answer.entity';
import { gradeAttempt } from './quiz-attempt-grading';

type QuestionSnapshot = QuestionDeliveryDTO & {
  correctChoiceIds: string[];
  skillIds: string[];
  explanation: string | null;
};

function shuffle<T>(items: T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

@Injectable()
export class QuizAttemptService {
  constructor(
    @InjectRepository(Quiz) private readonly quizzes: Repository<Quiz>,
    private readonly course: CourseClient,
    private readonly learning: LearningClient,
  ) {}

  async catalog(user: AuthUser, context: CourseRequestContext) {
    if (!canLearn(user)) throw new ForbiddenException();
    const courses = await this.learning.quizCourses(user.id, context);
    const ids = [
      ...new Set(
        courses.flatMap((c) => c.quizReferences.map((ref) => ref.quizId)),
      ),
    ];
    const quizzes = ids.length
      ? await this.quizzes.find({
          where: { id: In(ids) },
          select: {
            id: true,
            title: true,
            courseId: true,
            status: true,
            assessmentVersion: true,
            placement: true,
          },
        })
      : [];
    const byId = new Map(quizzes.map((q) => [q.id, q]));
    return courses.map(({ courseId, title, enrolledAt, quizReferences }) => {
      let missing = 0,
        unavailable = 0;
      const references = new Map(
        quizReferences.map((ref) => [ref.quizId, ref]),
      );
      const items = [...references.values()].flatMap((ref) => {
        const quiz = byId.get(ref.quizId);
        if (!quiz || quiz.courseId !== courseId) {
          missing++;
          return [];
        }
        if (
          quiz.status !== 'PUBLISHED' ||
          quiz.assessmentVersion !== ref.assessmentVersion ||
          quiz.placement !==
            (ref.lessonTitle === null ? 'SECTION_END' : 'LESSON')
        ) {
          unavailable++;
          return [];
        }
        return [{ ...ref, title: quiz.title }];
      });
      return { courseId, title, enrolledAt, items, missing, unavailable };
    });
  }

  async listMine(
    query: AttemptQuery,
    user: AuthUser,
  ): Promise<PageData<QuizAttemptSummaryData>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where = query.quizId
      ? { userId: user.id, quizId: query.quizId }
      : { userId: user.id };
    const [attempts, total] = await this.quizzes.manager
      .getRepository(QuizAttempt)
      .findAndCount({
        where,
        relations: { quiz: true },
        order: { startedAt: 'DESC', id: 'DESC' },
        skip: (page - 1) * limit,
        take: limit,
      });
    const items = attempts.map((attempt) => {
      const result = this.result(attempt);
      return parseContract('QuizAttemptSummaryData', {
        attemptId: attempt.id,
        quizId: attempt.quizId,
        quizTitle: attempt.quiz.title,
        courseId: attempt.courseId,
        assessmentVersion: attempt.assessmentVersion,
        attemptStatus: attempt.attemptStatus,
        gradingStatus: attempt.gradingStatus,
        startedAt: attempt.startedAt.toISOString(),
        expiresAt: attempt.expiresAt.toISOString(),
        submittedAt: attempt.submittedAt?.toISOString() ?? null,
        finishedAt:
          attempt.attemptStatus === 'SUBMITTED'
            ? (attempt.submittedAt?.toISOString() ?? null)
            : attempt.attemptStatus === 'EXPIRED'
              ? attempt.expiresAt.toISOString()
              : null,
        revision: attempt.revision,
        score: result.score,
        maxScore: result.maxScore,
        passed: result.passed,
        gradedAt: result.gradedAt,
      });
    });
    return { items, page, limit, total };
  }

  async getReview(id: string, user: AuthUser): Promise<QuizReviewData> {
    const attempt = await this.quizzes.manager
      .getRepository(QuizAttempt)
      .findOneBy({ id });
    if (!attempt)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Attempt was not found',
        details: {},
      });
    if (attempt.userId !== user.id)
      throw new ForbiddenException({
        code: 'NOT_ATTEMPT_OWNER',
        message: 'Only the attempt owner may review this attempt',
        details: {},
      });
    if (
      attempt.policySnapshot.reviewPolicy !== 'AFTER_SUBMISSION' ||
      attempt.gradingStatus !== 'GRADED'
    )
      throw new ForbiddenException({
        code: 'REVIEW_NOT_AVAILABLE',
        message: 'Review is not available for this attempt',
        details: {},
      });
    const saved = await this.quizzes.manager
      .getRepository(AttemptAnswer)
      .findBy({ attemptId: id });
    const answers = new Map(saved.map((answer) => [answer.questionId, answer]));
    const questions = (attempt.questionsSnapshot as QuestionSnapshot[]).map(
      (question) => {
        const answer = answers.get(question.id);
        if (answer && answer.pointsAwarded === null)
          throw new InternalServerErrorException({
            code: 'INTERNAL_ERROR',
            message: 'Graded answer has no saved points',
            details: {},
          });
        return {
          questionId: question.id,
          type: question.type,
          prompt: question.prompt,
          choices: question.choices,
          selectedChoiceIds: answer?.selectedChoiceIds ?? [],
          correctChoiceIds: question.correctChoiceIds,
          pointsAwarded: answer ? Number(answer.pointsAwarded) : 0,
          maxPoints: question.points,
          explanation: question.explanation,
        };
      },
    );
    return parseContract('QuizReviewData', {
      attemptId: attempt.id,
      assessmentVersion: attempt.assessmentVersion,
      questions,
    });
  }

  async getResult(id: string, user: AuthUser): Promise<QuizResultV2Data> {
    const attempt = await this.quizzes.manager
      .getRepository(QuizAttempt)
      .findOneBy({ id });
    if (!attempt)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Attempt was not found',
        details: {},
      });
    if (attempt.userId !== user.id)
      throw new ForbiddenException({
        code: 'NOT_ATTEMPT_OWNER',
        message: 'Only the attempt owner may view this result',
        details: {},
      });
    return this.result(attempt);
  }

  async get(
    id: string,
    user: AuthUser,
    requestId = '',
  ): Promise<StartAttemptData> {
    const attempt = await this.quizzes.manager
      .getRepository(QuizAttempt)
      .findOneBy({ id });
    if (!attempt)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Attempt was not found',
        details: {},
      });
    if (attempt.userId !== user.id)
      throw new ForbiddenException({
        code: 'NOT_ATTEMPT_OWNER',
        message: 'Only the attempt owner may view this attempt',
        details: {},
      });
    if (attempt.attemptStatus === 'IN_PROGRESS')
      await this.course.requireLearnerCourseAccess(
        attempt.courseId,
        user.id,
        { requestId },
        attempt.startedAt,
      );
    const saved = await this.quizzes.manager
      .getRepository(AttemptAnswer)
      .findBy({ attemptId: id });
    const order = new Map(
      (attempt.questionsSnapshot as QuestionSnapshot[]).map(
        (question, index) => [question.id, index],
      ),
    );
    const answers = saved
      .sort(
        (a, b) =>
          (order.get(a.questionId) ?? 0) - (order.get(b.questionId) ?? 0),
      )
      .map((answer) => ({
        questionId: answer.questionId,
        selectedChoiceIds: answer.selectedChoiceIds,
      }));
    return this.delivery(attempt, answers);
  }

  async submit(
    id: string,
    body: SubmitAttemptRequest,
    key: string,
    user: AuthUser,
    requestId: string,
  ): Promise<ApiResponse<QuizResultV2Data>> {
    return this.quizzes.manager.transaction(async (manager) => {
      const attempts = manager.getRepository(QuizAttempt);
      const attempt = await attempts.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!attempt)
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: 'Attempt was not found',
          details: {},
        });
      if (attempt.userId !== user.id)
        throw new ForbiddenException({
          code: 'NOT_ATTEMPT_OWNER',
          message: 'Only the attempt owner may submit',
          details: {},
        });

      const keys = manager.getRepository(IdempotencyKey);
      const storageKey = this.storageKey(id, key);
      const requestHash = createHash('sha256')
        .update(
          JSON.stringify({
            attemptId: id,
            expectedRevision: body.expectedRevision,
          }),
        )
        .digest('hex');
      const previous = await keys.findOneBy({
        idempotencyKey: storageKey,
        userId: user.id,
        operation: 'submitAttempt',
      });
      if (previous) {
        if (
          previous.resourceId !== id ||
          previous.requestHash !== requestHash ||
          !previous.responseBody
        )
          throw new ConflictException({
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency-Key was used with different submit data',
            details: {},
          });
        return previous.responseBody as unknown as ApiResponse<QuizResultV2Data>;
      }

      if (
        attempt.expiresAt.getTime() <= Date.now() ||
        attempt.attemptStatus === 'EXPIRED'
      )
        throw new ConflictException({
          code: 'ATTEMPT_EXPIRED',
          message: 'Attempt time has ended',
          details: {},
        });
      if (attempt.attemptStatus !== 'IN_PROGRESS')
        throw new ConflictException({
          code: 'ATTEMPT_ALREADY_SUBMITTED',
          message: 'Attempt was already submitted',
          details: {},
        });
      if (attempt.revision !== body.expectedRevision)
        throw new ConflictException({
          code: 'REVISION_CONFLICT',
          message: 'Answers changed since the supplied revision',
          details: {},
        });

      await this.course.requireLearnerCourseAccess(
        attempt.courseId,
        user.id,
        { requestId },
        attempt.startedAt,
      );
      if (attempt.expiresAt.getTime() <= Date.now())
        throw new ConflictException({
          code: 'ATTEMPT_EXPIRED',
          message: 'Attempt time has ended',
          details: {},
        });
      await gradeAttempt(manager, attempt, 'SUBMITTED', new Date());
      const result = this.result(attempt);
      const response: ApiResponse<QuizResultV2Data> = {
        data: result,
        meta: { requestId },
      };
      await keys.save(
        keys.create({
          idempotencyKey: storageKey,
          userId: user.id,
          operation: 'submitAttempt',
          resourceId: id,
          requestHash,
          responseStatus: 200,
          responseBody: response as unknown as Record<string, unknown>,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        }),
      );
      return response;
    });
  }

  async saveAnswers(
    id: string,
    body: SaveAnswersRequest,
    user: AuthUser,
    requestId = '',
  ): Promise<QuizAttemptData> {
    return this.quizzes.manager.transaction(async (manager) => {
      const attempts = manager.getRepository(QuizAttempt);
      const attempt = await attempts.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!attempt)
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: 'Attempt was not found',
          details: {},
        });
      if (attempt.userId !== user.id)
        throw new ForbiddenException({
          code: 'NOT_ATTEMPT_OWNER',
          message: 'Only the attempt owner may save answers',
          details: {},
        });
      if (attempt.expiresAt.getTime() <= Date.now())
        throw new ConflictException({
          code: 'ATTEMPT_EXPIRED',
          message: 'Attempt time has ended',
          details: {},
        });
      if (attempt.attemptStatus !== 'IN_PROGRESS')
        throw new ConflictException({
          code: 'ATTEMPT_ALREADY_SUBMITTED',
          message: 'Attempt is no longer in progress',
          details: {},
        });
      if (attempt.revision !== body.expectedRevision)
        throw new ConflictException({
          code: 'REVISION_CONFLICT',
          message: 'Answers changed since the supplied revision',
          details: {},
        });

      const snapshots = new Map(
        (attempt.questionsSnapshot as QuestionSnapshot[]).map((question) => [
          question.id,
          question,
        ]),
      );
      const seen = new Set<string>();
      for (const answer of body.answers) {
        const question = snapshots.get(answer.questionId);
        if (
          !question ||
          seen.has(answer.questionId) ||
          (question.type === 'SINGLE_CHOICE' &&
            answer.selectedChoiceIds.length > 1) ||
          new Set(answer.selectedChoiceIds).size !==
            answer.selectedChoiceIds.length ||
          answer.selectedChoiceIds.some(
            (choiceId) =>
              !question.choices.some((choice) => choice.id === choiceId),
          )
        ) {
          throw new UnprocessableEntityException({
            code: 'INVALID_ANSWER',
            message: 'Answer does not match this attempt',
            details: {},
          });
        }
        seen.add(answer.questionId);
      }

      const answers = manager.getRepository(AttemptAnswer);
      await answers.delete({ attemptId: id });
      const selected = body.answers.filter(
        (answer) => answer.selectedChoiceIds.length > 0,
      );
      if (selected.length)
        await answers.save(
          selected.map((answer) =>
            answers.create({
              attemptId: id,
              quizId: attempt.quizId,
              questionId: answer.questionId,
              selectedChoiceIds: answer.selectedChoiceIds,
              pointsAwarded: null,
              isCorrect: null,
            }),
          ),
        );
      await this.course.requireLearnerCourseAccess(
        attempt.courseId,
        user.id,
        { requestId },
        attempt.startedAt,
      );
      if (attempt.expiresAt.getTime() <= Date.now())
        throw new ConflictException({
          code: 'ATTEMPT_EXPIRED',
          message: 'Attempt time has ended',
          details: {},
        });
      attempt.revision += 1;
      await attempts.save(attempt);
      return parseContract('QuizAttemptData', {
        attemptId: attempt.id,
        quizId: attempt.quizId,
        courseId: attempt.courseId,
        userId: attempt.userId,
        assessmentVersion: attempt.assessmentVersion,
        policySnapshot: attempt.policySnapshot,
        attemptStatus: attempt.attemptStatus,
        gradingStatus: attempt.gradingStatus,
        startedAt: attempt.startedAt.toISOString(),
        expiresAt: attempt.expiresAt.toISOString(),
        submittedAt: attempt.submittedAt?.toISOString() ?? null,
        revision: attempt.revision,
        answers: selected,
      });
    });
  }

  async start(
    id: string,
    _body: StartAttemptRequest,
    key: string,
    user: AuthUser,
    context: CourseRequestContext,
  ): Promise<ApiResponse<StartAttemptData>> {
    if (!canLearn(user))
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'An active learner account is required',
        details: {},
      });
    const quiz = await this.quizzes.findOneBy({ id });
    if (!quiz)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Quiz was not found',
        details: {},
      });
    if (quiz.status !== 'PUBLISHED')
      throw new ConflictException({
        code: 'QUIZ_NOT_AVAILABLE',
        message: 'Quiz is not published',
        details: {},
      });
    const previous = await this.quizzes.manager
      .getRepository(IdempotencyKey)
      .findOneBy({
        idempotencyKey: this.storageKey(id, key),
        userId: user.id,
        operation: 'startAttempt',
      });
    if (previous) {
      const replay = this.replay(previous, id);
      await this.course.requireLearnerCourseAccess(
        quiz.courseId,
        user.id,
        context,
        new Date(replay.data.startedAt),
      );
      return replay;
    }
    const quizData: QuizData = {
      id: quiz.id,
      courseId: quiz.courseId,
      chapterId: quiz.chapterId,
      lessonId: quiz.lessonId,
      placement: quiz.placement,
      title: quiz.title,
      policy: quiz.policy,
      instructorId: quiz.instructorId,
      status: quiz.status,
      assessmentVersion: quiz.assessmentVersion,
      version: quiz.version,
    } as QuizData;
    const access = await this.course.requireLearnerQuizAccess(
      quizData,
      user.id,
      context,
    );
    const structure = await this.course.learningStructure(
      quiz.courseId,
      access.contentVersion,
      context,
    );
    await this.learning.requirePrerequisites(quizData, structure, context);

    return this.quizzes.manager.transaction(async (manager) => {
      const lockedQuiz = await manager.getRepository(Quiz).findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (
        !lockedQuiz ||
        lockedQuiz.status !== 'PUBLISHED' ||
        lockedQuiz.assessmentVersion !== quiz.assessmentVersion
      )
        throw new ConflictException({
          code: 'QUIZ_NOT_AVAILABLE',
          message: 'Quiz changed before the attempt started',
          details: {},
        });
      const keys = manager.getRepository(IdempotencyKey);
      const savedKey = await keys.findOneBy({
        idempotencyKey: this.storageKey(id, key),
        userId: user.id,
        operation: 'startAttempt',
      });
      if (savedKey) {
        const replay = this.replay(savedKey, id);
        await this.course.requireLearnerCourseAccess(
          quiz.courseId,
          user.id,
          context,
          new Date(replay.data.startedAt),
        );
        return replay;
      }
      const attempts = manager.getRepository(QuizAttempt);
      const active = await attempts.findOneBy({
        quizId: id,
        userId: user.id,
        assessmentVersion: quiz.assessmentVersion,
        attemptStatus: 'IN_PROGRESS',
        ...(access.enrolledAt
          ? { startedAt: MoreThanOrEqual(new Date(access.enrolledAt)) }
          : {}),
      });
      let attempt = active;
      if (attempt && attempt.expiresAt.getTime() <= Date.now())
        throw new ConflictException({
          code: 'ATTEMPT_EXPIRED',
          message: 'Existing attempt has expired and awaits grading',
          details: {},
        });
      if (!attempt) {
        const count = await attempts.countBy({
          quizId: id,
          userId: user.id,
          assessmentVersion: quiz.assessmentVersion,
        });
        if (count >= lockedQuiz.policy.maxAttempts)
          throw new ConflictException({
            code: 'ATTEMPT_LIMIT_REACHED',
            message: 'Attempt limit reached',
            details: {},
          });
        const questions = await manager.getRepository(QuizQuestion).find({
          where: { quizId: id },
          order: { sortOrder: 'ASC', id: 'ASC' },
        });
        if (!questions.length)
          throw new UnprocessableEntityException({
            code: 'INVALID_QUIZ_POLICY',
            message: 'Published quiz has no questions',
            details: {},
          });
        const snapshots: QuestionSnapshot[] = questions.map((question) => ({
          id: question.id,
          type: question.type,
          prompt: question.prompt,
          choices: lockedQuiz.policy.shuffleChoices
            ? shuffle(question.choices)
            : [...question.choices],
          points: Number(question.points),
          correctChoiceIds: [...question.correctChoiceIds],
          skillIds: [...question.skillIds],
          explanation: question.explanation,
        }));
        const startedAt = new Date();
        attempt = await attempts.save(
          attempts.create({
            quizId: id,
            courseId: lockedQuiz.courseId,
            userId: user.id,
            assessmentVersion: lockedQuiz.assessmentVersion,
            policySnapshot: structuredClone(lockedQuiz.policy),
            questionsSnapshot: lockedQuiz.policy.shuffleQuestions
              ? shuffle(snapshots)
              : snapshots,
            attemptStatus: 'IN_PROGRESS',
            gradingStatus: 'NOT_GRADED',
            startedAt,
            expiresAt: new Date(
              startedAt.getTime() + lockedQuiz.policy.durationSeconds * 1000,
            ),
            submittedAt: null,
            revision: 0,
          }),
        );
      }
      // A new start key can resume an existing attempt. Restore its persisted
      // selections instead of making the client believe the answer set is empty.
      const savedAnswers = active
        ? await manager
            .getRepository(AttemptAnswer)
            .findBy({ attemptId: attempt.id })
        : [];
      const selections = new Map(
        savedAnswers.map((answer) => [
          answer.questionId,
          answer.selectedChoiceIds,
        ]),
      );
      const answers = (attempt.questionsSnapshot as QuestionSnapshot[])
        .filter((question) => selections.has(question.id))
        .map((question) => ({
          questionId: question.id,
          selectedChoiceIds: selections.get(question.id)!,
        }));
      const data = this.delivery(attempt, answers);
      const response: ApiResponse<StartAttemptData> = {
        data,
        meta: { requestId: context.requestId },
      };
      await keys.save(
        keys.create({
          idempotencyKey: this.storageKey(id, key),
          userId: user.id,
          operation: 'startAttempt',
          resourceId: id,
          requestHash: this.hash(id),
          responseStatus: 201,
          responseBody: response as unknown as Record<string, unknown>,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        }),
      );
      return response;
    });
  }

  private delivery(
    attempt: QuizAttempt,
    answers: StartAttemptData['answers'] = [],
  ): StartAttemptData {
    const snapshots = attempt.questionsSnapshot as QuestionSnapshot[];
    const questions = snapshots.map((question) =>
      parseContract('QuestionDeliveryDTO', {
        id: question.id,
        type: question.type,
        prompt: question.prompt,
        choices: question.choices,
        points: question.points,
      }),
    );
    return parseContract('StartAttemptData', {
      attemptId: attempt.id,
      quizId: attempt.quizId,
      courseId: attempt.courseId,
      userId: attempt.userId,
      assessmentVersion: attempt.assessmentVersion,
      policySnapshot: attempt.policySnapshot,
      attemptStatus: attempt.attemptStatus,
      gradingStatus: attempt.gradingStatus,
      startedAt: attempt.startedAt.toISOString(),
      expiresAt: attempt.expiresAt.toISOString(),
      submittedAt: attempt.submittedAt?.toISOString() ?? null,
      revision: attempt.revision,
      answers,
      questions,
      serverTime: new Date().toISOString(),
    });
  }

  private result(attempt: QuizAttempt): QuizResultV2Data {
    const base = {
      attemptId: attempt.id,
      quizId: attempt.quizId,
      courseId: attempt.courseId,
      userId: attempt.userId,
      assessmentVersion: attempt.assessmentVersion,
      attemptStatus: attempt.attemptStatus,
      gradingStatus: attempt.gradingStatus,
    };
    if (attempt.gradingStatus !== 'GRADED')
      return parseContract('QuizResultV2Data', {
        ...base,
        score: null,
        maxScore: null,
        passed: null,
        gradedAt: null,
      });
    if (
      attempt.score === null ||
      attempt.maxScore === null ||
      attempt.passed === null ||
      attempt.gradedAt === null
    )
      throw new InternalServerErrorException({
        code: 'INTERNAL_ERROR',
        message: 'Graded attempt has incomplete result data',
        details: {},
      });
    return parseContract('QuizResultV2Data', {
      ...base,
      score: Number(attempt.score),
      maxScore: Number(attempt.maxScore),
      passed: attempt.passed,
      gradedAt: attempt.gradedAt.toISOString(),
    });
  }

  private hash(id: string): string {
    return createHash('sha256')
      .update(JSON.stringify({ quizId: id, body: {} }))
      .digest('hex');
  }

  private storageKey(id: string, key: string): string {
    return createHash('sha256')
      .update(JSON.stringify({ resourceId: id, key }))
      .digest('hex');
  }

  private replay(
    record: IdempotencyKey,
    id: string,
  ): ApiResponse<StartAttemptData> {
    if (
      record.resourceId !== id ||
      record.requestHash !== this.hash(id) ||
      !record.responseBody
    )
      throw new ConflictException({
        code: 'IDEMPOTENCY_CONFLICT',
        message:
          'Idempotency-Key was used for a different or unfinished request',
        details: {},
      });
    return record.responseBody as unknown as ApiResponse<StartAttemptData>;
  }
}
