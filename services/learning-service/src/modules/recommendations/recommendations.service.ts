import { Injectable } from '@nestjs/common';
import { canLearn } from '@lms/auth';
import type {
  AuthUser,
  EnrollmentSnapshotData,
  PageData,
  PageQuery,
  RecommendationData,
} from '@lms/contracts';
import { apiError } from '../../common/api-error';
import { LearningDatabase } from '../../database/learning-database';
import { readReportEvidence } from '../../database/report-evidence';
import { CourseClient } from '../../integrations/course.client';
import type { CourseRequestContext } from '../../integrations/course.client';
import { QuizClient } from '../../integrations/quiz.client';
import { MasteryService } from '../mastery/mastery.service';
import { weightedScorePercent } from '../mastery/rules/weighted-score';
import { ProgressService } from '../progress/progress.service';
import {
  lessonRecommendations,
  quizRecommendation,
} from './rules/content-recommendations';
import { weakSkills } from './rules/weak-skills';
import { recommendationTargets } from './rules/prerequisite-graph';
import {
  masteryTrends,
  rankRecommendations,
  rankTargets,
} from './rules/rank-recommendations';
import type { RecommendationCandidate } from './rules/rank-recommendations';
import { SkillPrerequisitesRepository } from './repositories/skill-prerequisites.repository';

@Injectable()
export class RecommendationsService {
  constructor(
    private readonly course: CourseClient,
    private readonly mastery: MasteryService,
    private readonly progress: ProgressService,
    private readonly quiz: QuizClient,
    private readonly prerequisites: SkillPrerequisitesRepository,
    private readonly database: LearningDatabase,
  ) {}

  async list(
    user: AuthUser,
    context: CourseRequestContext,
    { page, limit }: Required<PageQuery>,
  ): Promise<PageData<RecommendationData>> {
    if (!canLearn(user))
      throw apiError('FORBIDDEN', 'An active learner account is required');

    const candidates: RecommendationCandidate[] = [];
    const enrollments: EnrollmentSnapshotData[] = [];
    for await (const enrollment of this.course.enrollments(context)) {
      enrollments.push(enrollment);
    }
    if (enrollments.length) {
      // One consistent read across enrollments. Recommendations never persist
      // mastery, so do not open/lock a writer transaction for each course.
      // Writer locks in mastery refresh, grading and migration remain intact.
      const [structures, { rows, graphs, asOf }] = await Promise.all([
        enrollments.length === 1
          ? this.course
              .structure(enrollments[0]!, context)
              .then((value) => [value])
          : this.progress.loadPinnedStructures(enrollments, context),
        this.database.readSnapshot(async (manager, asOf) => ({
          rows: await readReportEvidence(
            manager,
            enrollments,
            asOf,
            'recommendations',
          ),
          graphs: await this.prerequisites.list(
            enrollments.map((e) => e.courseId),
            manager,
          ),
          asOf,
        })),
      ]);
      const graphsByCourse = new Map(
        graphs.map((graph) => [graph.courseId, graph.edges]),
      );
      for (let offset = 0; offset < rows.length; offset += 4) {
        const batch = await Promise.all(
          rows.slice(offset, offset + 4).map((row, index) => {
            const structure = structures[offset + index]!;
            return this.courseRecommendations(row.enrollment, context, asOf, {
              mastery: this.mastery.recommendationEvidenceFromRows(
                row.enrollment,
                structure,
                row.migrations,
                row.attempts,
                row.skills,
              ),
              content: () =>
                this.progress.recommendableContentFromRows(
                  row.enrollment,
                  structure,
                  row.migrations,
                  row.items,
                  row.attempts,
                ),
              edges: graphsByCourse.get(row.enrollment.courseId) ?? [],
            });
          }),
        );
        candidates.push(...batch.flat());
      }
    }
    const recommendations = rankRecommendations(candidates);
    const offset = (page - 1) * limit;
    return {
      page,
      limit,
      total: recommendations.length,
      items: recommendations.slice(offset, offset + limit),
    };
  }

  private async courseRecommendations(
    enrollment: EnrollmentSnapshotData,
    context: CourseRequestContext,
    now: number,
    evidence: {
      mastery: ReturnType<MasteryService['recommendationEvidenceFromRows']>;
      content: () => ReturnType<
        ProgressService['recommendableContentFromRows']
      >;
      edges: Awaited<ReturnType<SkillPrerequisitesRepository['get']>>['edges'];
    },
  ): Promise<RecommendationCandidate[]> {
    const candidates: RecommendationCandidate[] = [];
    const { skills, activeSkills, history } = evidence.mastery;
    const weak = weakSkills(skills, new Set(activeSkills.keys()));
    if (!weak.length) return candidates;
    const { edges } = evidence;
    const { lessons, lessonOrders, quizzes } = evidence.content();
    const targets = rankTargets(
      recommendationTargets(
        weak,
        skills,
        activeSkills,
        edges,
        masteryTrends(history, now, weightedScorePercent),
      ),
    );
    candidates.push(
      ...lessonRecommendations(
        enrollment.courseId,
        lessons,
        targets,
        lessonOrders,
      ),
    );
    for (const item of quizzes) {
      const availability = await this.quiz.recommendationContext(
        item.quizId,
        {
          courseId: enrollment.courseId,
          userId: enrollment.userId,
          assessmentVersion: item.assessmentVersion,
        },
        context.requestId,
      );
      const recommendation = quizRecommendation(
        item,
        availability,
        targets,
        lessonOrders,
      );
      if (recommendation) candidates.push(recommendation);
    }
    return candidates;
  }
}
