import { Injectable } from '@nestjs/common';
import { canLearn } from '@lms/auth';
import type { EntityManager } from 'typeorm';
import type {
  AuthUser,
  CourseLearningStructure,
  EnrollmentSnapshotData,
  GradedAssessmentSummary,
  MasteryData,
  MasteryHistoryPoint,
  PageData,
  PageQuery,
  SkillMasteryData,
} from '@lms/contracts';
import { apiError } from '../../common/api-error';
import { CourseClient } from '../../integrations/course.client';
import type { CourseRequestContext } from '../../integrations/course.client';
import { lockCourseMigration } from '../../database/course-migration-lock';
import { ProgressService } from '../progress/progress.service';
import { CourseItemMigration } from '../progress/entities/course-item-migration.entity';
import { AssessmentAttemptsRepository } from '../progress-sync/repositories/assessment-attempts.repository';
import type { AssessmentAttempt } from '../progress-sync/entities/assessment-attempt.entity';
import { MasteryCalculator } from './mastery-calculator';
import { CourseSkill } from './entities/course-skill.entity';
import {
  MasteryResultsRepository,
  masteryAttemptKey,
} from './repositories/mastery-results.repository';
import { classifyMastery, readMasteryThresholds } from './rules/mastery-level';
import { masteryTimeline } from './rules/mastery-timeline';

function usableScores(
  result: GradedAssessmentSummary,
  skillNames: Map<string, string>,
) {
  // Producers should emit one summary per skill. Discard ambiguous legacy entries.
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const { skillId } of result.skillScores) {
    if (seen.has(skillId)) repeated.add(skillId);
    seen.add(skillId);
  }
  return result.skillScores.filter(
    ({ skillId, score, maxScore }) =>
      skillNames.has(skillId) &&
      !repeated.has(skillId) &&
      Number.isFinite(score) &&
      Number.isFinite(maxScore) &&
      maxScore > 0 &&
      score >= 0 &&
      score <= maxScore,
  );
}

@Injectable()
export class MasteryService {
  private readonly thresholds = readMasteryThresholds(process.env);

  constructor(
    private readonly courses: CourseClient,
    private readonly saved: MasteryResultsRepository,
    private readonly calculator: MasteryCalculator,
    private readonly attempts: AssessmentAttemptsRepository,
    private readonly progress: ProgressService,
  ) {}

  async current(
    courseId: string,
    user: AuthUser,
    context: CourseRequestContext,
  ): Promise<MasteryData> {
    return this.refresh(
      courseId,
      user,
      context,
      (_manager, _enrollment, data) => data,
    );
  }

  async history(
    courseId: string,
    pageQuery: Required<PageQuery>,
    user: AuthUser,
    context: CourseRequestContext,
  ): Promise<PageData<MasteryHistoryPoint>> {
    return this.refresh(courseId, user, context, (manager, enrollment) =>
      this.saved.history(manager, enrollment, pageQuery),
    );
  }

  async recommendationEvidence(
    enrollment: EnrollmentSnapshotData,
    structure: CourseLearningStructure,
    asOf: number,
  ) {
    return this.saved.refresh(enrollment, async (manager) => {
      return this.recommendationSummary(
        await this.loadEvidence(manager, enrollment, structure, asOf),
      );
    });
  }

  recommendationEvidenceFromRows(
    enrollment: EnrollmentSnapshotData,
    structure: CourseLearningStructure,
    migrations: CourseItemMigration[],
    attempts: AssessmentAttempt[],
    courseSkills: CourseSkill[],
  ) {
    return this.recommendationSummary(
      this.reportingEvidence(
        enrollment,
        structure,
        migrations,
        attempts,
        courseSkills,
      ),
    );
  }

  private recommendationSummary({
    currentSkills,
    courseSkills,
    contributing,
  }: ReturnType<MasteryService['reportingEvidence']>) {
    return {
      skills: currentSkills,
      activeSkills: new Map(
        courseSkills
          .filter(({ status }) => status === 'ACTIVE')
          .map(({ id, name }) => [id, name]),
      ),
      history: contributing.map(({ result, effectiveAt, scores }) => ({
        effectiveAt,
        gradedAt: result.gradedAt,
        attemptId: result.attemptId,
        assessmentVersion: result.assessmentVersion,
        scores,
      })),
    };
  }

  private async refresh<T>(
    courseId: string,
    user: AuthUser,
    context: CourseRequestContext,
    finish: (
      manager: EntityManager,
      enrollment: EnrollmentSnapshotData,
      data: MasteryData,
    ) => Promise<T> | T,
  ): Promise<T> {
    if (!canLearn(user))
      throw apiError('FORBIDDEN', 'An active learner account is required');

    for await (const { enrollment, course } of this.courses.enrolledCourses(
      context,
    )) {
      if (
        enrollment.courseId.toLowerCase() !== courseId ||
        enrollment.userId !== user.id ||
        enrollment.status === 'CANCELLED'
      )
        continue;
      const [structure] = await this.progress.loadPinnedStructures(
        [{ ...enrollment, publishedVersion: course.contentVersion }],
        context,
      );
      return this.saved.refresh(enrollment, async (manager) => {
        const { results, skillNames, currentSkills } = await this.loadEvidence(
          manager,
          enrollment,
          structure!,
        );
        const { existing, previous } = await this.saved.readState(
          manager,
          enrollment,
        );
        const recordedAt = new Date().toISOString();
        const points = results.flatMap(
          ({ result, scope, effectiveAt }, index) => {
            if (existing.has(masteryAttemptKey(result))) return [];
            return [
              {
                attemptId: result.attemptId,
                assessmentVersion: result.assessmentVersion,
                contentVersion: enrollment.contentVersion,
                gradedAt: result.gradedAt,
                effectiveAt: new Date(effectiveAt).toISOString(),
                recordedAt,
                algorithmVersion: this.calculator.algorithmVersion,
                skills: this.summarize(
                  results
                    .slice(0, index + 1)
                    .filter(({ key }) => scope.keys.has(key))
                    .map(({ scores }) => scores),
                  skillNames,
                ),
              },
            ];
          },
        );
        await this.saved.saveSnapshots(manager, enrollment, points);
        const current = await this.saved.saveCurrent(
          manager,
          enrollment,
          {
            courseId,
            userId: user.id,
            skills: currentSkills,
            algorithmVersion: this.calculator.algorithmVersion,
          },
          previous,
        );
        return finish(manager, enrollment, current);
      });
    }
    throw apiError('ENROLLMENT_REQUIRED', 'Course access is required');
  }

  private async loadEvidence(
    manager: EntityManager,
    enrollment: EnrollmentSnapshotData,
    structure: CourseLearningStructure,
    asOf = Infinity,
  ) {
    const { courseId } = enrollment;
    await lockCourseMigration(manager, courseId);
    const migrations = await manager.getRepository(CourseItemMigration).find({
      where: { courseId },
      order: {
        contentVersion: 'DESC',
        appliedAt: 'DESC',
        targetItemId: 'ASC',
      },
    });
    const attempts = await this.attempts.list(enrollment, manager);
    const courseSkills = await manager
      .getRepository(CourseSkill)
      .findBy({ courseId });
    return this.reportingEvidence(
      enrollment,
      structure,
      migrations.filter(({ appliedAt }) => appliedAt.getTime() <= asOf),
      attempts.filter(({ gradedAt }) => gradedAt.getTime() <= asOf),
      courseSkills,
    );
  }

  /** Same mastery rules for a read-only cohort snapshot; no per-learner DB refresh. */
  reportingEvidence(
    enrollment: EnrollmentSnapshotData,
    structure: CourseLearningStructure,
    migrations: CourseItemMigration[],
    attempts: AssessmentAttempt[],
    courseSkills: CourseSkill[],
  ) {
    const skillNames = new Map(courseSkills.map(({ id, name }) => [id, name]));
    const timeline = masteryTimeline(
      enrollment,
      structure,
      migrations,
      attempts,
    );
    const results = timeline.results.flatMap((entry) => {
      const scores = usableScores(entry.result, skillNames);
      return scores.length ? [{ ...entry, scores }] : [];
    });
    const contributing = results.filter(({ key }) =>
      timeline.currentScope.keys.has(key),
    );
    const currentSkills = this.summarize(
      contributing.map(({ scores }) => scores),
      skillNames,
    );
    return { results, skillNames, currentSkills, courseSkills, contributing };
  }

  private summarize(
    attempts: GradedAssessmentSummary['skillScores'][],
    skillNames: Map<string, string>,
  ): SkillMasteryData[] {
    const evidence = new Map<string, GradedAssessmentSummary['skillScores']>();
    for (const scores of attempts) {
      for (const score of scores) {
        const { skillId } = score;
        const entry = evidence.get(skillId) ?? [];
        entry.push(score);
        evidence.set(skillId, entry);
      }
    }

    return [...evidence.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([skillId, scores]) => {
        const scorePercent = this.calculator.scorePercent(scores);
        const evidenceCount = scores.length;
        let questionCount: number | null = 0;
        for (const entry of scores) {
          if (
            entry.questionCount === undefined ||
            !Number.isSafeInteger(entry.questionCount) ||
            entry.questionCount < 1 ||
            !Number.isSafeInteger(questionCount + entry.questionCount)
          ) {
            questionCount = null;
            break;
          }
          questionCount += entry.questionCount;
        }
        const level = classifyMastery(
          { scorePercent, evidenceCount },
          this.thresholds,
        );
        return level === null
          ? []
          : [
              {
                skillId,
                skillName: skillNames.get(skillId),
                scorePercent,
                evidenceCount,
                questionCount,
                level,
              },
            ];
      });
  }
}
