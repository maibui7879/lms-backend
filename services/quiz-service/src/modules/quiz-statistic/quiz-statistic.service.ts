import {
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { parseContract } from '@lms/contracts';
import type {
  AuthUser,
  LearnerAssessmentSummary,
  PageData,
  PageQuery,
  QuizStatisticsData,
} from '@lms/contracts';
import { DataSource } from 'typeorm';
import {
  CourseClient,
  type CourseRequestContext,
} from '../../integrations/course.client';

@Injectable()
export class QuizStatisticService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly course: CourseClient,
  ) {}

  async getQuizStatistics(
    quizId: string,
    user: AuthUser,
    context: CourseRequestContext,
  ): Promise<QuizStatisticsData> {
    if (
      user.status !== 'ACTIVE' ||
      !['INSTRUCTOR', 'ADMIN'].includes(user.role)
    )
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'An active course owner or admin is required',
        details: {},
      });

    const [quiz] = await this.dataSource.query<
      { courseId: string; instructorId: string; assessmentVersion: number }[]
    >(
      'SELECT course_id AS "courseId", instructor_id AS "instructorId", assessment_version AS "assessmentVersion" FROM quizzes WHERE id = $1',
      [quizId],
    );
    if (!quiz)
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Quiz was not found',
        details: {},
      });
    if (
      user.role !== 'ADMIN' &&
      quiz.instructorId.toLowerCase() !== user.id.toLowerCase()
    )
      throw new ForbiddenException({
        code: 'NOT_COURSE_OWNER',
        message: 'Course ownership is required',
        details: {},
      });
    await this.course.requirePreviewAccess(
      quiz.courseId,
      context,
      user.role === 'ADMIN',
    );

    const [totals] = await this.dataSource.query<
      {
        gradedAttempts: number;
        averageScorePercent: number | null;
        passRatePercent: number | null;
      }[]
    >(
      `SELECT count(*)::int AS "gradedAttempts",
              avg(score * 100 / nullif(max_score, 0))::float8 AS "averageScorePercent",
              (100.0 * count(*) FILTER (WHERE passed = true) /
                nullif(count(*), 0))::float8 AS "passRatePercent"
       FROM quiz_attempts
       WHERE quiz_id = $1 AND assessment_version = $2
         AND grading_status = 'GRADED'
         AND policy_snapshot->>'quizType' = 'GRADED'`,
      [quizId, quiz.assessmentVersion],
    );
    const questions = await this.dataSource.query<
      {
        questionId: string;
        responses: number;
        correctResponses: number;
        difficultyPercent: number | null;
      }[]
    >(
      `SELECT q.id AS "questionId",
              count(answer.id)::int AS responses,
              count(answer.id) FILTER (WHERE answer.is_correct = true)::int AS "correctResponses",
              (100.0 * count(answer.id) FILTER (WHERE answer.is_correct = false) /
                nullif(count(answer.id), 0))::float8 AS "difficultyPercent"
       FROM quiz_questions q
       LEFT JOIN quiz_attempts attempt
         ON attempt.quiz_id = q.quiz_id
         AND attempt.assessment_version = $2
         AND attempt.grading_status = 'GRADED'
         AND attempt.policy_snapshot->>'quizType' = 'GRADED'
       LEFT JOIN attempt_answers answer
         ON answer.attempt_id = attempt.id AND answer.question_id = q.id
       WHERE q.quiz_id = $1
       GROUP BY q.id, q.sort_order
       ORDER BY q.sort_order, q.id`,
      [quizId, quiz.assessmentVersion],
    );
    if (!totals)
      throw new InternalServerErrorException({
        code: 'INTERNAL_ERROR',
        message: 'Invalid quiz statistics result',
        details: {},
      });
    return parseContract('QuizStatisticsData', {
      quizId,
      assessmentVersion: quiz.assessmentVersion,
      ...totals,
      questions,
    });
  }

  async listLearnerAssessments(
    courseId: string,
    query: PageQuery,
    user: AuthUser,
    context: CourseRequestContext,
  ): Promise<PageData<LearnerAssessmentSummary>> {
    if (
      user.status !== 'ACTIVE' ||
      !['INSTRUCTOR', 'ADMIN'].includes(user.role)
    )
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'An active course owner or admin is required',
        details: {},
      });
    await this.course.requirePreviewAccess(
      courseId,
      context,
      user.role === 'ADMIN',
    );
    return this.assessmentPage(courseId, query);
  }

  async listLearnerAssessmentsInternal(
    courseId: string,
    query: PageQuery,
  ): Promise<PageData<LearnerAssessmentSummary>> {
    return this.assessmentPage(courseId, query);
  }

  private async assessmentPage(
    courseId: string,
    query: PageQuery,
  ): Promise<PageData<LearnerAssessmentSummary>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const [result] = await this.dataSource.query<
      { items: unknown; total: number }[]
    >(
      `
      WITH summaries AS (
        SELECT user_id AS "userId", course_id AS "courseId",
               quiz_id AS "quizId", assessment_version AS "assessmentVersion",
               count(*) FILTER (WHERE grading_status = 'GRADED')::int AS "gradedAttempts",
               max(CASE WHEN grading_status = 'GRADED' AND max_score > 0
                        THEN score * 100 / max_score END) AS "bestScorePercent",
               coalesce(bool_or(passed) FILTER (WHERE grading_status = 'GRADED'), false) AS passed
        FROM quiz_attempts
        WHERE course_id = $1 AND policy_snapshot->>'quizType' = 'GRADED'
        GROUP BY user_id, course_id, quiz_id, assessment_version
      ), paged AS (
        SELECT * FROM summaries
        ORDER BY "userId", "quizId", "assessmentVersion"
        LIMIT $3::int OFFSET ($2::bigint - 1) * $3::bigint
      )
      SELECT (SELECT count(*)::int FROM summaries) AS total,
             coalesce(jsonb_agg(paged ORDER BY "userId", "quizId", "assessmentVersion"), '[]'::jsonb) AS items
      FROM paged
      `,
      [courseId, page, limit],
    );
    if (
      !result ||
      !Array.isArray(result.items) ||
      !Number.isSafeInteger(result.total)
    )
      throw new InternalServerErrorException({
        code: 'INTERNAL_ERROR',
        message: 'Invalid assessment statistics result',
        details: {},
      });
    return {
      items: result.items.map((item) =>
        parseContract('LearnerAssessmentSummary', item),
      ),
      page,
      limit,
      total: result.total,
    };
  }
}
