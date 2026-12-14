import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import type {
  CourseLearningStructure,
  CourseProgressData,
  EnrollmentSnapshotData,
  GradedAssessmentSummary,
  LearnerProgressDetail,
  LearnerProgressSummary,
  LearningAnalyticsData,
  LearningAnalyticsQuery,
  LearningPercentBand,
  LearningReportDateQuery,
  LearningStatisticsData,
  LearningReportOverviewData,
  LearningWeakSkillsData,
  PageData,
  PageQuery,
} from '@lms/contracts';
import { apiError } from '../../common/api-error';
import { IdentityClient } from '../../integrations/identity.client';
import { CourseClient } from '../../integrations/course.client';
import type { CourseRequestContext } from '../../integrations/course.client';
import { MasteryService } from '../mastery/mastery.service';
import { ProgressService } from '../progress/progress.service';
import { hasSkillEvidence } from '../recommendations/rules/weak-skills';
import type { CourseLearnerData } from '@lms/contracts';

function summarize({
  userId,
  enrollmentId: _enrollmentId,
  ...progress
}: CourseProgressData): LearnerProgressSummary {
  return { userId, progress };
}

function inRange({ fromAt, toAt }: LearningReportDateQuery) {
  const from = fromAt === undefined ? -Infinity : Date.parse(fromAt);
  const to = toAt === undefined ? Infinity : Date.parse(toAt);
  if (Number.isNaN(from) || Number.isNaN(to) || from >= to)
    throw apiError('VALIDATION_ERROR', 'fromAt must be earlier than toAt');
  return (time: string | Date) => {
    const value = typeof time === 'string' ? Date.parse(time) : time.getTime();
    return value >= from && value < to;
  };
}

function bands(): LearningPercentBand[] {
  return [0, 25, 50, 75].map((fromPercent) => ({
    fromPercent,
    toPercent: fromPercent + 25,
    count: 0,
  }));
}

function countBand(distribution: LearningPercentBand[], percent: number) {
  distribution[Math.min(Math.floor(percent / 25), distribution.length - 1)]
    .count++;
}

type ScoreSeries = Omit<
  LearningAnalyticsData['quizScores'][number],
  'trend'
> & {
  days: Map<string, { gradedAttempts: number; totalScorePercent: number }>;
};

function countGrade(
  series: Map<string, ScoreSeries>,
  result: GradedAssessmentSummary,
) {
  const { quizId, assessmentVersion, score, maxScore, gradedAt } = result;
  const percent = (score / maxScore) * 100;
  if (
    !Number.isFinite(percent) ||
    percent < 0 ||
    percent > 100 ||
    maxScore <= 0
  )
    return;
  const key = `${quizId}:${assessmentVersion}`;
  const quiz = series.get(key) ?? {
    quizId,
    assessmentVersion,
    gradedAttempts: 0,
    scoreDistribution: bands(),
    days: new Map<
      string,
      { gradedAttempts: number; totalScorePercent: number }
    >(),
  };
  series.set(key, quiz);
  quiz.gradedAttempts++;
  countBand(quiz.scoreDistribution, percent);
  const day = new Date(gradedAt).toISOString().slice(0, 10);
  const totals = quiz.days.get(day) ?? {
    gradedAttempts: 0,
    totalScorePercent: 0,
  };
  totals.gradedAttempts++;
  totals.totalScorePercent += percent;
  quiz.days.set(day, totals);
}

@Injectable()
export class InstructorReportsService {
  constructor(
    private readonly course: CourseClient,
    private readonly progress: ProgressService,
    private readonly mastery: MasteryService,
    private readonly identity: IdentityClient,
  ) {}

  private async pageNames(
    rows: CourseLearnerData[],
    context: CourseRequestContext,
  ) {
    // Only resolve IDs from the authorized Course roster, never caller-supplied IDs.
    return this.identity
      .learnerNames(
        rows.map((row) => row.userId),
        context.requestId,
      )
      .catch(() => new Map<string, string>());
  }

  async overview(
    courseId: string,
    query: LearningReportDateQuery,
    context: CourseRequestContext,
  ): Promise<LearningReportOverviewData> {
    const included = inRange(query);
    const current = this.course.getCourse(courseId, context);
    const [course, cohort] = await Promise.all([
      current,
      this.rosterRows(courseId, context),
    ]);
    if (
      course.status !== 'PUBLISHED' ||
      course.moderationStatus === 'SUSPENDED'
    )
      throw apiError('FORBIDDEN', 'Reports require an approved course');
    const [names, results] = await Promise.all([
      this.pageNames(cohort.learners.slice(0, 20), context),
      this.progress.reportingProgressBatch(
        cohort.learners.map((row) => row.enrollment),
        context,
        cohort.structures,
      ),
    ]);
    return {
      statistics: this.aggregateStatistics(courseId, results),
      analytics: this.aggregateAnalytics(courseId, results, included),
      learners: {
        page: 1,
        limit: 20,
        total: results.length,
        items: results
          .slice(0, 20)
          .map(({ progress }) => ({
            ...summarize(progress),
            displayName: names.get(progress.userId) ?? null,
          })),
      },
    };
  }

  async list(
    courseId: string,
    query: Required<PageQuery>,
    context: CourseRequestContext,
  ): Promise<PageData<LearnerProgressSummary>> {
    const offset = (query.page - 1) * query.limit;
    // Reuse the authorized first 100 rows across the initial table and charts.
    const head =
      offset + query.limit <= 100
        ? await this.learnerPage(courseId, context, { page: 1, limit: 100 })
        : null;
    const { items, ...page } = head
      ? {
          ...head,
          ...query,
          items: head.items.slice(offset, offset + query.limit),
        }
      : await this.learnerPage(courseId, context, query);
    const [names, results] = await Promise.all([
      this.pageNames(items, context),
      this.progress.reportingProgressBatch(
        items.map((i) => i.enrollment),
        context,
      ),
    ]);
    const summaries = results.map(({ progress }) => ({
      ...summarize(progress),
      displayName: names.get(progress.userId) ?? null,
    }));
    return { ...page, items: summaries };
  }

  async detail(
    courseId: string,
    userId: string,
    context: CourseRequestContext,
  ): Promise<LearnerProgressDetail> {
    for await (const learner of this.readRoster(courseId, context)) {
      if (learner.userId !== userId) continue;
      const { enrollment } = learner;
      const snapshot = this.progress
        .reportStructures([enrollment], context)
        .then(([row]) => row!);
      const { progress, ...detail } = await this.progress.reportingDetail(
        enrollment,
        snapshot,
      );
      return { ...summarize(progress), ...detail };
    }
    throw apiError('NOT_FOUND', 'Learner is not enrolled in this course');
  }

  async statistics(
    courseId: string,
    query: LearningReportDateQuery,
    context: CourseRequestContext,
  ): Promise<LearningStatisticsData> {
    const included = inRange(query);
    const cohort = await this.rosterRows(courseId, context);
    const enrollments = cohort.learners.map((r) => r.enrollment);
    const results = await this.progress.reportingProgressBatch(
      enrollments.filter((e) => included(e.enrolledAt)),
      context,
      cohort.structures,
    );
    return this.aggregateStatistics(courseId, results);
  }

  private aggregateStatistics(
    courseId: string,
    results: Awaited<ReturnType<ProgressService['reportingProgressBatch']>>,
  ): LearningStatisticsData {
    let enrolledCount = 0;
    let completedCount = 0;
    let totalProgress = 0;
    for (const { progress } of results) {
      enrolledCount++;
      totalProgress += progress.lessonProgressPercent;
      if (progress.status === 'COMPLETED') completedCount++;
    }
    return {
      courseId,
      enrolledCount,
      completedCount,
      completionRatePercent: enrolledCount
        ? (completedCount / enrolledCount) * 100
        : null,
      averageProgressPercent: enrolledCount
        ? totalProgress / enrolledCount
        : null,
      updatedAt: new Date().toISOString(),
    };
  }

  async weakSkills(
    courseId: string,
    context: CourseRequestContext,
  ): Promise<LearningWeakSkillsData> {
    let now: number | undefined;
    let enrolledCount = 0;
    const bySkill = new Map<
      string,
      Omit<LearningWeakSkillsData['skills'][number], 'weakRatePercent'>
    >();
    const cohort = await this.rosterRows(courseId, context);
    const enrollments = cohort.learners.map((r) => r.enrollment);
    const { snapshots, rows, asOf } =
      await this.progress.reportingEvidenceBatch(enrollments, context);
    now = asOf;
    for (const [index, row] of rows.entries()) {
      enrolledCount++;
      const { currentSkills: skills, courseSkills } =
        this.mastery.reportingEvidence(
          row.enrollment,
          snapshots[index]!,
          row.migrations,
          row.attempts,
          row.skills,
        );
      const activeSkills = new Map(
        courseSkills
          .filter((s) => s.status === 'ACTIVE')
          .map((s) => [s.id, s.name]),
      );
      for (const skill of skills) {
        const skillName = activeSkills.get(skill.skillId);
        if (skillName === undefined || !hasSkillEvidence(skill)) continue;
        const total = bySkill.get(skill.skillId) ?? {
          skillId: skill.skillId,
          skillName,
          assessedLearnerCount: 0,
          weakLearnerCount: 0,
        };
        total.assessedLearnerCount++;
        if (skill.level === 'BEGINNER') total.weakLearnerCount++;
        bySkill.set(skill.skillId, total);
      }
    }
    const skills = [...bySkill.values()]
      .filter(({ weakLearnerCount }) => weakLearnerCount > 0)
      .map((skill) => ({
        ...skill,
        weakRatePercent:
          (skill.weakLearnerCount / skill.assessedLearnerCount) * 100,
      }))
      .sort(
        (a, b) =>
          b.weakLearnerCount - a.weakLearnerCount ||
          a.skillId.localeCompare(b.skillId),
      );
    return {
      courseId,
      enrolledCount,
      skills,
      updatedAt: new Date(now ?? Date.now()).toISOString(),
    };
  }

  async analytics(
    courseId: string,
    query: LearningAnalyticsQuery,
    context: CourseRequestContext,
  ): Promise<LearningAnalyticsData> {
    const included = inRange(query);
    const enrollments: EnrollmentSnapshotData[] = [];
    const cohort = await this.rosterRows(courseId, context);
    for (const learner of cohort.learners) {
      if (query.classId && learner.classId === undefined)
        throw apiError(
          'SERVICE_UNAVAILABLE',
          'Course did not provide class membership',
        );
      if (query.classId && learner.classId?.toLowerCase() !== query.classId)
        continue;
      enrollments.push(learner.enrollment);
    }
    const results = await this.progress.reportingProgressBatch(
      enrollments,
      context,
      cohort.structures,
    );
    return this.aggregateAnalytics(courseId, results, included, query);
  }

  private aggregateAnalytics(
    courseId: string,
    results: Awaited<ReturnType<ProgressService['reportingProgressBatch']>>,
    included: ReturnType<typeof inRange>,
    query: LearningAnalyticsQuery = {},
  ): LearningAnalyticsData {
    const scores = new Map<string, ScoreSeries>();
    const lessonProgressDistribution = bands();
    const lessonDays = new Map<string, number>();
    let enrolledCount = 0;
    for (const { progress, finishedLessons, evidence } of results) {
      enrolledCount++;
      countBand(lessonProgressDistribution, progress.lessonProgressPercent);
      for (const { completedAt } of finishedLessons) {
        if (!included(completedAt)) continue;
        const day = completedAt.toISOString().slice(0, 10);
        lessonDays.set(day, (lessonDays.get(day) ?? 0) + 1);
      }
      for (const { result } of evidence.attempts) {
        if (
          result.quizType !== 'GRADED' ||
          !included(result.gradedAt) ||
          (query.quizId && result.quizId !== query.quizId) ||
          (query.assessmentVersion &&
            result.assessmentVersion !== query.assessmentVersion)
        )
          continue;
        countGrade(scores, result);
      }
    }
    const lessonProgressTrend = [...lessonDays]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, completedLessons]) => ({ day, completedLessons }));
    const quizScores = [...scores.values()]
      .sort(
        (a, b) =>
          a.quizId.localeCompare(b.quizId) ||
          a.assessmentVersion - b.assessmentVersion,
      )
      .map(({ days, ...series }) => ({
        ...series,
        trend: [...days]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([day, { gradedAttempts, totalScorePercent }]) => ({
            day,
            gradedAttempts,
            averageScorePercent: totalScorePercent / gradedAttempts,
          })),
      }));
    return {
      courseId,
      enrolledCount,
      lessonProgressDistribution,
      lessonProgressTrend,
      quizScores,
      updatedAt: new Date().toISOString(),
    };
  }

  // Share only concurrent reads with identical Course permissions and pagination.
  private readonly pages = new Map<
    string,
    ReturnType<CourseClient['learnerPage']>
  >();
  private learnerPage(
    courseId: string,
    context: CourseRequestContext,
    query: Required<PageQuery>,
  ) {
    const session = createHash('sha256')
      .update(context.authorization)
      .digest('hex');
    const key = [
      session,
      context.userId,
      courseId,
      query.page,
      query.limit,
    ].join(':');
    const active = this.pages.get(key);
    if (active) return active;
    const request = this.course
      .learnerPage(courseId, context, query)
      .finally(() => this.pages.delete(key));
    this.pages.set(key, request);
    return request;
  }

  private readonly cohorts = new Map<
    string,
    Promise<{
      learners: CourseLearnerData[];
      structures: Map<string, Promise<CourseLearningStructure>>;
    }>
  >();
  private rosterRows(courseId: string, context: CourseRequestContext) {
    const key = createHash('sha256')
      .update(JSON.stringify([courseId, context.userId, context.authorization]))
      .digest('hex');
    const active = this.cohorts.get(key);
    if (active) return active;
    const read = (async () => {
      const rows: CourseLearnerData[] = [];
      const structures = new Map<string, Promise<CourseLearningStructure>>();
      // Read only versions present in the authorized roster. The batch query
      // runs alongside Learning evidence without competing for the roster connection.
      const preload = (items: CourseLearnerData[]) => {
        const missing = [
          ...new Map(
            items.map(
              ({ enrollment: e }) =>
                [e.courseId + ':' + e.contentVersion, e] as const,
            ),
          ),
        ].filter(([key]) => !structures.has(key));
        if (!missing.length) return;
        const batch = this.progress.reportStructures(
          missing.map(([, e]) => e),
          context,
        );
        for (const [index, [key]] of missing.entries()) {
          const request = batch.then((r) => r[index]!);
          void request.catch(() => {});
          structures.set(key, request);
        }
      };
      for await (const learner of this.readRoster(courseId, context, preload))
        rows.push(learner);
      return { learners: rows, structures };
    })().finally(() => this.cohorts.delete(key));
    this.cohorts.set(key, read);
    return read;
  }
  private async *readRoster(
    courseId: string,
    context: CourseRequestContext,
    onPage?: (items: CourseLearnerData[]) => void,
  ) {
    const seen = new Set<string>();
    const limit = 100;
    // Read the first two pages together. Every request still checks Course
    // ownership, and the normal total/duplicate checks validate both responses.
    const head = this.learnerPage(courseId, context, { page: 1, limit });
    const following = onPage
      ? this.learnerPage(courseId, context, { page: 2, limit }).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        )
      : undefined;
    let expectedTotal: number | undefined;
    for (let page = 1; ; page++) {
      const next = page === 2 ? await following : undefined;
      if (next && 'error' in next) throw next.error;
      const { items, total } =
        page === 1
          ? await head
          : next && 'value' in next
            ? next.value
            : await this.learnerPage(courseId, context, { page, limit });
      if (expectedTotal !== undefined && expectedTotal !== total)
        throw apiError(
          'SERVICE_UNAVAILABLE',
          'Course roster changed while reading',
        );
      expectedTotal = total;
      onPage?.(items);
      for (const learner of items) {
        if (seen.has(learner.userId))
          throw apiError(
            'SERVICE_UNAVAILABLE',
            'Course returned a duplicate learner',
          );
        seen.add(learner.userId);
        yield learner;
      }
      if (page * limit >= total) return;
    }
  }
}
