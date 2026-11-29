import {
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { parseContract } from '@lms/contracts';
import type {
  AttemptAccessData,
  GradedAssessmentSummary,
  QuizRecommendationContext,
  QuizRecommendationContextQuery,
} from '@lms/contracts';
import type { Repository } from 'typeorm';
import { QuizQuestion } from '../quiz-question/entities/quiz-question.entity';
import { Quiz } from '../quiz/entities/quiz.entity';
import { QuizAttempt } from './entities/quiz-attempt.entity';

@Injectable()
export class QuizInternalService {
  constructor(
    @InjectRepository(QuizAttempt)
    private readonly attempts: Repository<QuizAttempt>,
    @InjectRepository(Quiz) private readonly quizzes: Repository<Quiz>,
    @InjectRepository(QuizQuestion)
    private readonly questions: Repository<QuizQuestion>,
  ) {}

  async attemptAccess(id: string): Promise<AttemptAccessData> {
    const attempt = await this.attempts.findOneBy({ id });
    if (!attempt)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Attempt was not found',
        details: {},
      });
    return parseContract('AttemptAccessData', {
      attemptId: attempt.id,
      userId: attempt.userId,
      courseId: attempt.courseId,
      eventId: attempt.eventId,
      attemptStatus: attempt.attemptStatus,
      gradingStatus: attempt.gradingStatus,
    });
  }

  async gradedAssessment(id: string): Promise<GradedAssessmentSummary> {
    const attempt = await this.attempts.findOneBy({ id });
    if (!attempt)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Attempt was not found',
        details: {},
      });
    if (attempt.gradingStatus !== 'GRADED')
      throw new ConflictException({
        code: 'COURSE_REQUIREMENTS_NOT_MET',
        message: 'Attempt has not been graded yet',
        details: {},
      });
    if (
      attempt.score === null ||
      attempt.maxScore === null ||
      attempt.passed === null ||
      attempt.gradedAt === null ||
      attempt.skillScores === null
    )
      throw new InternalServerErrorException({
        code: 'INTERNAL_ERROR',
        message: 'Graded attempt has incomplete result data',
        details: {},
      });
    return parseContract('GradedAssessmentSummary', {
      attemptId: attempt.id,
      quizId: attempt.quizId,
      courseId: attempt.courseId,
      userId: attempt.userId,
      assessmentVersion: attempt.assessmentVersion,
      quizType: attempt.policySnapshot.quizType,
      passingScorePercent: attempt.policySnapshot.passingScorePercent,
      score: Number(attempt.score),
      maxScore: Number(attempt.maxScore),
      passed: attempt.passed,
      gradedAt: attempt.gradedAt.toISOString(),
      skillScores: attempt.skillScores,
    });
  }

  async recommendationContext(
    id: string,
    query: QuizRecommendationContextQuery,
  ): Promise<QuizRecommendationContext> {
    const quiz = await this.quizzes.findOneBy({ id });
    if (
      !quiz ||
      quiz.courseId.toLowerCase() !== query.courseId.toLowerCase() ||
      quiz.assessmentVersion !== query.assessmentVersion
    )
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Quiz or assessment version was not found',
        details: {},
      });

    const [questions, attemptCount, hasActiveAttempt] = await Promise.all([
      this.questions.findBy({ quizId: id }),
      this.attempts.countBy({
        quizId: id,
        userId: query.userId,
        assessmentVersion: query.assessmentVersion,
      }),
      this.attempts.existsBy({
        quizId: id,
        userId: query.userId,
        assessmentVersion: query.assessmentVersion,
        attemptStatus: 'IN_PROGRESS',
      }),
    ]);
    const attemptsRemaining = Math.max(
      0,
      quiz.policy.maxAttempts - attemptCount,
    );
    return parseContract('QuizRecommendationContext', {
      quizId: quiz.id,
      courseId: quiz.courseId,
      userId: query.userId,
      assessmentVersion: quiz.assessmentVersion,
      quizType: quiz.policy.quizType,
      skillIds: [
        ...new Set(questions.flatMap((question) => question.skillIds)),
      ],
      attemptsRemaining,
      canStart:
        quiz.status === 'PUBLISHED' &&
        attemptsRemaining > 0 &&
        !hasActiveAttempt,
    });
  }
}
