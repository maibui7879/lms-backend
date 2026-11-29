import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomInt } from 'node:crypto';
import { parseContract } from '@lms/contracts';
import type {
  ApiResponse,
  AuthUser,
  QuestionDeliveryDTO,
  QuizData,
  QuizAttemptData,
  SaveAnswersRequest,
  StartAttemptData,
  StartAttemptRequest,
} from '@lms/contracts';
import type { Repository } from 'typeorm';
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

  async saveAnswers(
    id: string,
    body: SaveAnswersRequest,
    user: AuthUser,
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
    if (user.role !== 'STUDENT' || user.status !== 'ACTIVE')
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'An active student account is required',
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
    if (previous) return this.replay(previous, id);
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
      if (savedKey) return this.replay(savedKey, id);
      const attempts = manager.getRepository(QuizAttempt);
      const active = await attempts.findOneBy({
        quizId: id,
        userId: user.id,
        assessmentVersion: quiz.assessmentVersion,
        attemptStatus: 'IN_PROGRESS',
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
      const data = this.delivery(attempt);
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

  private delivery(attempt: QuizAttempt): StartAttemptData {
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
      answers: [],
      questions,
      serverTime: new Date().toISOString(),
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
