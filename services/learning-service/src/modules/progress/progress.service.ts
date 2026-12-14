import { mapConcurrent } from '../../common/map-concurrent';
import { createHash } from 'node:crypto';
import { enqueueNotification } from '../notifications/enqueue-notification';
import { Injectable } from '@nestjs/common';
import type {
  ChapterAccessData,
  CompleteItemRequest,
  CompleteLessonRequest,
  CourseChapterAccessData,
  CourseLearningStructure,
  CourseProgressData,
  EnrollmentSnapshotData,
  GradedAssessmentSummary,
  ItemProgressData,
  LearningDashboardCourse,
  LearningItemData,
  LearningNextStep,
  LearningRecentQuiz,
  LearningResumeData,
  LessonOutline,
  LessonProgressData,
  LearningContentQuery,
  SaveResumeRequest,
} from '@lms/contracts';
import type { EntityManager } from 'typeorm';
import { apiError } from '../../common/api-error';
import { lockCourseMigration } from '../../database/course-migration-lock';
import { LearningDatabase } from '../../database/learning-database';
import { readInstructorEvidence } from '../../database/instructor-evidence';
import { readDashboardEvidence } from '../../database/dashboard-evidence';
import { CourseClient } from '../../integrations/course.client';
import type { CourseRequestContext } from '../../integrations/course.client';
import { AssessmentAttemptsRepository } from '../progress-sync/repositories/assessment-attempts.repository';
import { ItemCompletionsRepository } from './repositories/item-completions.repository';
import type { LearningResume } from './entities/learning-resume.entity';
import type { LessonCompletion } from './entities/lesson-completion.entity';
import type { ItemCompletion } from './entities/item-completion.entity';
import type { CourseItemMigration } from './entities/course-item-migration.entity';
import type { AssessmentAttempt } from '../progress-sync/entities/assessment-attempt.entity';
import { LearningResumeRepository } from './repositories/learning-resume.repository';
import { LessonCompletionsRepository } from './repositories/lesson-completions.repository';
import {
  progressEvidence,
  requiredLessonItemIds,
  lessonCompletionValid,
  lessonInvalidatedAt,
  lessonMigrationGeneration,
} from './rules/progress-evidence';
import type { ProgressEvidence } from './rules/progress-evidence';
import { recentQuiz, sortRecentQuizzes } from './rules/recent-quiz';
import { CourseItemMigrationsRepository } from './repositories/course-item-migrations.repository';
import { applyItemMigrations, itemMigration } from './rules/item-migrations';
import type { LearningStructure } from './rules/item-migrations';
import { courseContentSearch } from './rules/course-content-search';

@Injectable()
export class ProgressService {
  constructor(
    private readonly course: CourseClient,
    private readonly completions: ItemCompletionsRepository,
    private readonly assessments: AssessmentAttemptsRepository,
    private readonly lessonCompletions: LessonCompletionsRepository,
    private readonly resumes: LearningResumeRepository,
    private readonly migrations: CourseItemMigrationsRepository,
    private readonly database: LearningDatabase,
  ) {}

  /** Called only inside a mutation transaction, before and after its write. */
  async observeCompletion(
    manager: EntityManager,
    enrollment: EnrollmentSnapshotData,
    pinnedStructure: CourseLearningStructure,
  ): Promise<() => Promise<void>> {
    await lockCourseMigration(manager, enrollment.courseId);
    if (!this.matchesVersion(enrollment, pinnedStructure))
      throw apiError(
        'CONTENT_VERSION_MISMATCH',
        'Notification context must match the enrollment',
      );
    await this.pinNotificationContext(manager, enrollment, pinnedStructure);
    const structure = await this.applyMigrations(
      enrollment,
      pinnedStructure,
      Infinity,
      manager,
    );
    const completed = async () =>
      (await this.readCourseProgress(enrollment, structure, Infinity, manager))
        .progress.status === 'COMPLETED';
    const before = await completed();
    return async () => {
      if (!before && (await completed()))
        await this.notifyCourseCompleted(manager, enrollment, structure);
    };
  }

  private async notifyCourseCompleted(
    manager: EntityManager,
    enrollment: EnrollmentSnapshotData,
    structure: LearningStructure,
  ) {
    const claim = await manager.query<unknown[]>(
      `INSERT INTO learning_completion_notification_claims (enrollment_id, enrolled_at, content_version, generation)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING enrollment_id`,
      [
        enrollment.enrollmentId,
        enrollment.enrolledAt,
        enrollment.contentVersion,
        structure.migrations?.length ?? 0,
      ],
    );
    if (claim.length)
      await enqueueNotification(manager, {
        recipient: { kind: 'USER', userId: enrollment.userId },
        type: 'COURSE_COMPLETED',
        courseId: enrollment.courseId,
        revisionId: null,
        resourceId: enrollment.enrollmentId,
        title: 'Course completed',
        message: 'You have completed your course.',
      });
  }

  async pinNotificationContext(
    manager: EntityManager,
    enrollment: EnrollmentSnapshotData,
    structure: CourseLearningStructure,
    lockHeld = false,
  ) {
    if (!this.matchesVersion(enrollment, structure))
      throw apiError(
        'CONTENT_VERSION_MISMATCH',
        'Notification context must match the enrollment',
      );
    if (!lockHeld) await lockCourseMigration(manager, enrollment.courseId);
    await manager.query(
      `INSERT INTO learning_notification_context
       (enrollment_id, enrolled_at, content_version, user_id, course_id, enrollment, structure)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (enrollment_id, enrolled_at, content_version)
       DO NOTHING`,
      [
        enrollment.enrollmentId,
        enrollment.enrolledAt,
        enrollment.contentVersion,
        enrollment.userId,
        enrollment.courseId,
        enrollment,
        structure,
      ],
    );
  }

  /** Repository invokes this after checkCourseMutation holds the course lock. */
  private async observeProgressCompletion(
    manager: EntityManager,
    enrollment: EnrollmentSnapshotData,
    pinnedStructure: CourseLearningStructure,
  ) {
    await this.pinNotificationContext(
      manager,
      enrollment,
      pinnedStructure,
      true,
    );
    const structure = await this.applyMigrations(
      enrollment,
      pinnedStructure,
      Infinity,
      manager,
    );
    const [items, attempts, lessons] = await Promise.all([
      this.completions.list(enrollment, manager),
      this.assessments.list(enrollment, manager),
      this.lessonCompletions.list(enrollment, manager),
    ]);
    const completed = (
      currentItems: ItemCompletion[],
      currentLessons: LessonCompletion[],
    ) =>
      this.summarizeCourseProgress(
        enrollment,
        structure,
        progressEvidence(structure, currentItems, attempts),
        currentLessons,
      ).progress.status === 'COMPLETED';
    const before = completed(items, lessons);
    return async (saved: ItemCompletion | LessonCompletion) => {
      if (before) return;
      // Only the saved completion changes while this transaction holds the
      // shared course lock. Reuse grading/migration evidence and project the
      // returned row instead of issuing another three database reads.
      const currentItems =
        'learningItemId' in saved
          ? [
              ...items.filter(
                (item) => item.learningItemId !== saved.learningItemId,
              ),
              saved,
            ]
          : items;
      const currentLessons =
        'lessonId' in saved
          ? [
              ...lessons.filter((lesson) => lesson.lessonId !== saved.lessonId),
              saved,
            ]
          : lessons;
      if (completed(currentItems, currentLessons))
        await this.notifyCourseCompleted(manager, enrollment, structure);
    };
  }

  /** Called by enrollment delivery only; GETs and ordinary replays never drain checks. */
  async initializeNotificationContext(
    manager: EntityManager,
    enrollment: EnrollmentSnapshotData,
    pinnedStructure: CourseLearningStructure,
  ) {
    await this.pinNotificationContext(manager, enrollment, pinnedStructure);
    const structure = await this.applyMigrations(
      enrollment,
      pinnedStructure,
      Infinity,
      manager,
    );
    const requirements = [
      ...structure.completionPolicy.requiredAssessments,
      ...structure.completionPolicy.chapterPolicies.flatMap(
        (policy) => policy.requiredAssessments,
      ),
    ];
    const checks = await manager.query<unknown[]>(
      `DELETE FROM learning_pending_completion_checks AS pending
       WHERE user_id = $1 AND course_id = $2 AND graded_at >= $3
         AND EXISTS (SELECT 1 FROM jsonb_array_elements($5::jsonb) requirement
           WHERE requirement->>'quizId' = pending.quiz_id::text
             AND (requirement->>'assessmentVersion')::integer = pending.assessment_version)
         AND NOT EXISTS (SELECT 1 FROM learning_notification_context AS newer
           WHERE newer.user_id = pending.user_id AND newer.course_id = pending.course_id
             AND (newer.enrolled_at > $3 OR (newer.enrolled_at = $3 AND newer.content_version > $4))
             AND newer.enrolled_at <= pending.graded_at)
       RETURNING event_id`,
      [
        enrollment.userId,
        enrollment.courseId,
        enrollment.enrolledAt,
        enrollment.contentVersion,
        JSON.stringify(requirements),
      ],
    );
    if (!checks.length) return;
    const { progress } = await this.readCourseProgress(
      enrollment,
      structure,
      Infinity,
      manager,
    );
    if (progress.status === 'COMPLETED')
      await this.notifyCourseCompleted(manager, enrollment, structure);
  }

  async observeAssessment(
    manager: EntityManager,
    userId: string,
    courseId: string,
    gradedAt: string,
    eventId: string,
    assessment: Pick<GradedAssessmentSummary, 'quizId' | 'assessmentVersion'>,
  ) {
    await lockCourseMigration(manager, courseId);
    const contexts = await manager.query<
      Array<{
        enrollment: EnrollmentSnapshotData;
        structure: CourseLearningStructure;
      }>
    >(
      `SELECT enrollment, structure FROM learning_notification_context
       WHERE user_id = $1 AND course_id = $2 AND enrolled_at <= $3
       ORDER BY enrolled_at DESC, content_version DESC LIMIT 1`,
      [userId, courseId, gradedAt],
    );
    const context = contexts[0];
    const migrated = context
      ? await this.applyMigrations(
          context.enrollment,
          context.structure,
          Infinity,
          manager,
        )
      : undefined;
    const requirements = migrated
      ? [
          ...migrated.completionPolicy.requiredAssessments,
          ...migrated.completionPolicy.chapterPolicies.flatMap(
            (policy) => policy.requiredAssessments,
          ),
        ]
      : [];
    if (
      !context ||
      !requirements.some(
        (row) =>
          row.quizId === assessment.quizId &&
          row.assessmentVersion === assessment.assessmentVersion,
      )
    )
      return async () => {
        // Preserve legacy quiz projection even if no enrollment event has been consumed yet.
        await manager.query(
          `INSERT INTO learning_pending_completion_checks (event_id, user_id, course_id, graded_at, quiz_id, assessment_version)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
          [
            eventId,
            userId,
            courseId,
            gradedAt,
            assessment.quizId,
            assessment.assessmentVersion,
          ],
        );
      };
    return this.observeCompletion(
      manager,
      context.enrollment,
      context.structure,
    );
  }

  async getLessonProgress(
    lessonId: string,
    context: CourseRequestContext,
    query: LearningContentQuery = {},
  ): Promise<LessonProgressData> {
    if (query.courseId && query.contentVersion !== undefined)
      return this.scopedLessonProgress(lessonId, context, {
        courseId: query.courseId,
        contentVersion: query.contentVersion,
      });
    const { enrollment, structure, lesson } = await this.findLesson(
      lessonId,
      context,
      query,
    );
    const [completion, evidence] = await Promise.all([
      this.lessonCompletions.find(enrollment, lesson.id),
      this.getEvidence(enrollment, structure),
    ]);
    return this.lessonProgress(
      enrollment,
      lesson,
      evidence,
      completion?.completedAt,
      completion?.migrationCount,
    );
  }

  private async scopedLessonProgress(
    lessonId: string,
    context: CourseRequestContext,
    query: Required<LearningContentQuery>,
  ): Promise<LessonProgressData> {
    const courseId = query.courseId.toLowerCase();
    const snapshot = this.pinnedStructure(
      { courseId, contentVersion: query.contentVersion },
      context,
    ).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    const enrollment = await this.findCourseEnrollment(courseId, context);
    if (query.contentVersion !== enrollment.contentVersion)
      throw apiError(
        'CONTENT_VERSION_MISMATCH',
        'Use the enrolled contentVersion',
      );
    // These reads require the current enrollment, but not the Course response.
    // Overlap them with the snapshot fetch. No progress or access is cached.
    const [result, migrations, completion, completions, attempts] =
      await Promise.all([
        snapshot,
        this.migrations.list(courseId),
        this.lessonCompletions.find(enrollment, lessonId),
        this.completions.list(enrollment),
        this.assessments.list(enrollment),
      ]);
    if ('error' in result) throw result.error;
    if (!this.matchesVersion(enrollment, result.value))
      throw apiError(
        'CONTENT_VERSION_MISMATCH',
        'The enrolled course version is unavailable',
      );
    const structure = applyItemMigrations(result.value, enrollment, migrations);
    const lesson = this.orderedLessons(structure).find(
      (entry) => entry.lesson.id.toLowerCase() === lessonId.toLowerCase(),
    )?.lesson;
    if (!lesson)
      throw apiError('NOT_FOUND', 'Lesson not found in an enrolled course');
    return this.lessonProgress(
      enrollment,
      lesson,
      progressEvidence(structure, completions, attempts),
      completion?.completedAt,
      completion?.migrationCount,
    );
  }

  async completeLesson(
    lessonId: string,
    body: CompleteLessonRequest,
    context: CourseRequestContext,
    query: LearningContentQuery = {},
  ): Promise<LessonProgressData> {
    const {
      enrollment,
      structure,
      rawStructure,
      lesson,
      chapterId,
      earlierLessons,
    } = await this.findLesson(
      lessonId,
      context,
      this.completionQuery(body, query),
    );
    const { contentVersion } = enrollment;
    if (body.contentVersion !== contentVersion) {
      throw apiError(
        'CONTENT_VERSION_MISMATCH',
        'Use the enrolled contentVersion',
      );
    }

    const evidence = await this.getEvidence(enrollment, structure);
    const { completionPolicy } = structure;
    const requiredIds = requiredLessonItemIds(completionPolicy);
    const missingRequiredItem = ({ id }: { id: string }) =>
      requiredIds.has(id) && !evidence.completedItems.has(id);
    const chapterLocked = this.chapterAccess(structure, evidence).some(
      (chapter) =>
        chapter.chapterId === chapterId && chapter.status === 'LOCKED',
    );
    if (
      chapterLocked ||
      (completionPolicy.sequence === 'SEQUENTIAL' &&
        earlierLessons.some(({ lesson }) =>
          lesson.items.some(missingRequiredItem),
        ))
    ) {
      throw apiError(
        'PREREQUISITE_NOT_COMPLETED',
        'Complete the previous requirements first',
      );
    }
    if (lesson.items.some(missingRequiredItem)) {
      throw apiError(
        'COURSE_REQUIREMENTS_NOT_MET',
        'Complete the required items first',
      );
    }

    const completion = await this.lessonCompletions.complete(
      enrollment,
      lesson.id,
      {
        courseId: enrollment.courseId,
        migrationCount: evidence.migrationCount,
      },
      lessonMigrationGeneration(lesson, evidence),
      (manager) =>
        this.observeProgressCompletion(manager, enrollment, rawStructure),
    );
    return this.lessonProgress(
      enrollment,
      lesson,
      evidence,
      completion.completedAt,
      completion.migrationCount,
    );
  }

  async getCourseProgress(
    courseId: string,
    context: CourseRequestContext,
  ): Promise<CourseProgressData> {
    const enrollment = await this.findCourseEnrollment(courseId, context);
    const { progress } = await this.loadCourseProgress(enrollment, context);
    return progress;
  }

  async reportingProgress(
    enrollment: EnrollmentSnapshotData,
    snapshot: CourseLearningStructure,
  ) {
    return this.database.readSnapshot((manager, asOf) =>
      this.readReportingProgress(enrollment, snapshot, asOf, manager),
    );
  }

  // Course structure is versioned and independent of learner identity. Only
  // coalesce in-flight requests, after Course authorized each roster read.
  private readonly reportReads = new Map<
    string,
    Promise<CourseLearningStructure>
  >();
  async reportStructures(
    enrollments: Pick<EnrollmentSnapshotData, 'courseId' | 'contentVersion'>[],
    context: CourseRequestContext,
  ) {
    const keyOf = (e: (typeof enrollments)[number]) =>
      e.courseId + ':' + e.contentVersion;
    const unique = [...new Map(enrollments.map((e) => [keyOf(e), e]))];
    const chunks = [];
    for (let i = 0; i < unique.length; i += 20)
      chunks.push(unique.slice(i, i + 20));
    const snapshots = new Map<string, CourseLearningStructure>();
    await mapConcurrent(chunks, 4, async (chunk) => {
      const missing = chunk.filter(([key]) => !this.reportReads.has(key));
      if (missing.length) {
        const batch = this.course.structures(
          missing.map(([, e]) => e),
          context,
        );
        missing.forEach(([key], index) => {
          const request = batch
            .then((rows) => rows[index]!)
            .finally(() => this.reportReads.delete(key));
          this.reportReads.set(key, request);
        });
      }
      await Promise.all(
        chunk.map(async ([key]) => {
          snapshots.set(key, await this.reportReads.get(key)!);
        }),
      );
    });
    return enrollments.map((e) => snapshots.get(keyOf(e))!);
  }

  private readonly reportEvidenceReads = new Map<
    string,
    Promise<{
      asOf: number;
      rows: Awaited<ReturnType<typeof readInstructorEvidence>>['rows'];
      snapshots: CourseLearningStructure[];
    }>
  >();

  reportingEvidenceBatch(
    enrollments: EnrollmentSnapshotData[],
    context: CourseRequestContext,
    structures?: Map<string, Promise<CourseLearningStructure>>,
  ) {
    const key = createHash('sha256')
      .update(
        JSON.stringify([context.authorization, context.userId, enrollments]),
      )
      .digest('hex');
    const active = this.reportEvidenceReads.get(key);
    if (active) return active;
    const read = Promise.all([
      structures
        ? Promise.all(
            enrollments.map(
              (e) =>
                structures.get(e.courseId + ':' + e.contentVersion) ??
                this.course.structure(e, context),
            ),
          )
        : this.reportStructures(enrollments, context),
      enrollments.length
        ? this.database.run((db) =>
            readInstructorEvidence(db.manager, enrollments),
          )
        : Promise.resolve({ asOf: Date.now(), rows: [] }),
    ])
      .then(([snapshots, data]) => ({ snapshots, ...data }))
      .finally(() => this.reportEvidenceReads.delete(key));
    this.reportEvidenceReads.set(key, read);
    return read;
  }

  async reportingProgressBatch(
    enrollments: EnrollmentSnapshotData[],
    context: CourseRequestContext,
    structures?: Map<string, Promise<CourseLearningStructure>>,
  ) {
    if (!enrollments.length) return [];
    const { snapshots, rows } = await this.reportingEvidenceBatch(
      enrollments,
      context,
      structures,
    );
    return rows.map(
      ({ enrollment, migrations, attempts, items, lessons }, index) => {
        const structure = applyItemMigrations(
          snapshots[index]!,
          enrollment,
          migrations,
        );
        const evidence = progressEvidence(structure, items, attempts);
        return this.summarizeCourseProgress(
          enrollment,
          structure,
          evidence,
          lessons,
        );
      },
    );
  }

  async reportingDetail(
    enrollment: EnrollmentSnapshotData,
    snapshot: Promise<CourseLearningStructure>,
  ) {
    const [pinned, { asOf, migrations, items, attempts, lessons, resume }] =
      await Promise.all([
        snapshot,
        this.database.readSnapshot(async (manager, asOf) => ({
          asOf,
          migrations: await this.migrations.list(enrollment.courseId, manager),
          items: await this.completions.list(enrollment, manager),
          attempts: await this.assessments.list(enrollment, manager),
          lessons: await this.lessonCompletions.list(enrollment, manager),
          resume: await this.resumes.find(enrollment, manager),
        })),
      ]);
    const migrated = applyItemMigrations(
      pinned,
      enrollment,
      migrations.filter((m) => m.appliedAt.getTime() <= asOf),
    );
    const result = this.summarizeCourseProgress(
      enrollment,
      migrated,
      progressEvidence(
        migrated,
        items.filter((i) => i.completedAt.getTime() <= asOf),
        attempts.filter((a) => a.gradedAt.getTime() <= asOf),
      ),
      lessons.filter((l) => l.completedAt.getTime() <= asOf),
    );
    const {
      progress,
      structure,
      finishedLessons,
      lessonCompletions,
      evidence,
    } = result;
    const dates = new Map(
      finishedLessons.map(({ lessonId, completedAt }) => [
        lessonId,
        completedAt,
      ]),
    );
    const completedLessons = this.orderedLessons(structure).flatMap(
      ({ lesson: { id, title } }) => {
        const completedAt = dates.get(id);
        return completedAt
          ? [{ lessonId: id, title, completedAt: completedAt.toISOString() }]
          : [];
      },
    );
    return {
      progress,
      completedLessons,
      lastActivityAt: this.latestLearningActivity(
        evidence,
        lessonCompletions,
        resume,
        asOf,
      ),
    };
  }

  private async readReportingProgress(
    enrollment: EnrollmentSnapshotData,
    snapshot: CourseLearningStructure,
    asOf: number,
    manager: EntityManager,
  ) {
    const structure = await this.applyMigrations(
      enrollment,
      snapshot,
      asOf,
      manager,
    );
    return this.readCourseProgress(enrollment, structure, asOf, manager);
  }

  async recommendableContent(
    enrollment: EnrollmentSnapshotData,
    pinnedStructure: CourseLearningStructure,
    asOf: number,
  ) {
    const structure = await this.applyMigrations(
      enrollment,
      pinnedStructure,
      asOf,
    );
    const evidence = await this.getEvidence(enrollment, structure, asOf);
    return this.recommendableStructureContent(structure, evidence);
  }

  recommendableContentFromRows(
    enrollment: EnrollmentSnapshotData,
    pinnedStructure: CourseLearningStructure,
    migrations: CourseItemMigration[],
    completions: ItemCompletion[],
    attempts: AssessmentAttempt[],
  ) {
    const structure = applyItemMigrations(
      pinnedStructure,
      enrollment,
      migrations,
    );
    return this.recommendableStructureContent(
      structure,
      progressEvidence(structure, completions, attempts),
    );
  }

  private recommendableStructureContent(
    structure: LearningStructure,
    evidence: ProgressEvidence,
  ) {
    const chapters = this.chapterAccess(structure, evidence);
    const items = this.orderedItems(structure);
    const accessibleLessons = new Set<string>();
    const quizzes: Extract<LearningItemData, { type: 'QUIZ' }>[] = [];
    const { completionPolicy } = structure;
    const requiredQuizzes = [
      ...completionPolicy.requiredAssessments,
      ...completionPolicy.chapterPolicies.flatMap(
        ({ requiredAssessments }) => requiredAssessments,
      ),
    ];
    const quizKeys = new Set(
      requiredQuizzes.map(
        ({ quizId, assessmentVersion }) => `${quizId}:${assessmentVersion}`,
      ),
    );
    items.forEach(({ item, lessonId }, index) => {
      if (item.type !== 'QUIZ') {
        if (
          !accessibleLessons.has(lessonId) &&
          this.canAccessItem(structure, evidence, items, index, chapters)
        )
          accessibleLessons.add(lessonId);
        return;
      }
      const key = `${item.quizId}:${item.assessmentVersion}`;
      if (
        !quizKeys.has(key) &&
        this.canAccessItem(structure, evidence, items, index, chapters)
      ) {
        quizzes.push(item);
        quizKeys.add(key);
      }
    });
    const lessons = this.orderedLessons(structure).map(({ lesson }) => lesson);
    return {
      lessons: lessons.filter(({ id }) => accessibleLessons.has(id)),
      lessonOrders: new Map(lessons.map(({ id }, index) => [id, index])),
      quizzes,
    };
  }

  async certificateEligible(
    enrollment: EnrollmentSnapshotData,
    pinnedStructure: CourseLearningStructure,
    manager: EntityManager,
  ): Promise<boolean> {
    if (!pinnedStructure.completionPolicy.certificateEnabled) return false;
    await lockCourseMigration(manager, enrollment.courseId);
    const asOf = await this.database.readTime(manager);
    if (Date.parse(enrollment.enrolledAt) > asOf) return false;
    const structure = await this.applyMigrations(
      enrollment,
      pinnedStructure,
      asOf,
      manager,
    );
    const evidence = await this.getEvidence(
      enrollment,
      structure,
      asOf,
      manager,
    );
    const lessons = await this.lessonCompletions.list(enrollment, manager);
    const { progress } = this.summarizeCourseProgress(
      enrollment,
      structure,
      evidence,
      lessons.filter(({ completedAt }) => completedAt.getTime() <= asOf),
    );
    return progress.status === 'COMPLETED';
  }

  async dashboardCourse(
    enrollment: EnrollmentSnapshotData,
    title: string,
    context: CourseRequestContext,
  ): Promise<{
    course: LearningDashboardCourse;
    recentQuizzes: LearningRecentQuiz[];
  }> {
    const [result, checkpoint] = await Promise.all([
      this.loadCourseProgress(enrollment, context),
      this.resumes.find(enrollment),
    ]);
    return this.dashboardEntry(enrollment, title, result, checkpoint);
  }

  // Only version-pinned Course data. Never store learner evidence or credentials.
  private readonly dashboardStructures = new Map<
    string,
    {
      expires: number;
      value: Promise<CourseLearningStructure>;
    }
  >();

  async loadPinnedStructures(
    enrollments: (EnrollmentSnapshotData & { publishedVersion?: number })[],
    context: CourseRequestContext,
  ) {
    const chunks: (typeof enrollments)[] = [];
    for (let i = 0; i < enrollments.length; i += 20)
      chunks.push(enrollments.slice(i, i + 20));
    const groups = await mapConcurrent(chunks, 4, async (chunk) => {
      // A new publication must revalidate availability of the original snapshot.
      const keyOf = (e: (typeof enrollments)[number]) =>
        [
          e.courseId,
          e.contentVersion,
          e.publishedVersion ?? e.contentVersion,
        ].join(':');
      const pending = new Map<string, Promise<CourseLearningStructure>>();
      const missing = new Map<string, EnrollmentSnapshotData>();
      for (const enrollment of chunk) {
        const key = keyOf(enrollment);
        const cached = this.dashboardStructures.get(key);
        if (cached && cached.expires > Date.now())
          pending.set(key, cached.value);
        else missing.set(key, enrollment);
      }
      const requests = [...missing.values()];
      if (requests.length) {
        const batch =
          requests.length === 1
            ? this.course
                .structure(requests[0]!, context)
                .then((value) => [value])
            : this.course.structures(requests, context);
        requests.forEach((enrollment, index) => {
          const key = keyOf(enrollment);
          const value = batch.then((structures) => {
            const structure = structures[index];
            if (!structure || !this.matchesVersion(enrollment, structure))
              throw apiError(
                'CONTENT_VERSION_MISMATCH',
                'The enrolled course version is unavailable',
              );
            return structure;
          });
          pending.set(key, value);
          this.rememberDashboardStructure(key, value);
        });
      }
      return Promise.all(chunk.map((e) => pending.get(keyOf(e))!));
    });
    return groups.flat();
  }

  private rememberDashboardStructure(
    key: string,
    value: Promise<CourseLearningStructure>,
  ) {
    this.dashboardStructures.delete(key);
    if (this.dashboardStructures.size >= 128) {
      const oldest = this.dashboardStructures.keys().next().value;
      if (oldest !== undefined) this.dashboardStructures.delete(oldest);
    }
    this.dashboardStructures.set(key, { expires: Date.now() + 60_000, value });
    void value.catch(() => {
      if (this.dashboardStructures.get(key)?.value === value)
        this.dashboardStructures.delete(key);
    });
  }

  async dashboardCoursesBatch(
    entries: { enrollment: EnrollmentSnapshotData; title: string }[],
    context: CourseRequestContext,
    includeChapters = false,
    includeQuizzes = false,
  ) {
    if (!entries.length) return [];
    const [structures, rows] = await Promise.all([
      this.loadPinnedStructures(
        entries.map((e) => e.enrollment),
        context,
      ),
      this.database.run((db) =>
        readDashboardEvidence(
          db.manager,
          entries.map((e) => e.enrollment),
        ),
      ),
    ]);
    return rows.map(
      (
        { enrollment, migrations, attempts, items, lessons, checkpoint },
        index,
      ) => {
        const structure = applyItemMigrations(
          structures[index]!,
          enrollment,
          migrations,
        );
        const evidence = progressEvidence(structure, items, attempts);
        const result = this.summarizeCourseProgress(
          enrollment,
          structure,
          evidence,
          lessons,
        );
        return this.dashboardEntry(
          enrollment,
          entries[index]!.title,
          result,
          checkpoint,
          includeChapters,
          includeQuizzes,
        );
      },
    );
  }

  private dashboardEntry(
    enrollment: EnrollmentSnapshotData,
    title: string,
    {
      structure,
      evidence,
      progress,
      completedLessons,
      chapterAccess,
      lessonCompletions,
    }: Awaited<ReturnType<ProgressService['readCourseProgress']>>,
    checkpoint: LearningResume | null,
    includeChapters = false,
    includeQuizzes = false,
  ) {
    const allDone =
      progress.status === 'COMPLETED' &&
      progress.completedRequiredLessons === progress.totalRequiredLessons;
    const nextStep = allDone
      ? null
      : this.nextStep(structure, evidence, completedLessons, checkpoint);
    const lastActivityAt =
      this.latestLearningActivity(evidence, lessonCompletions, checkpoint) ??
      new Date(enrollment.enrolledAt).toISOString();
    return {
      course: {
        ...progress,
        title,
        lastActivityAt,
        nextStep,
        ...(includeQuizzes && {
          quizReferences: structure.outline.chapters.flatMap((chapter) => {
            const base = {
              chapterTitle: chapter.title,
              chapterItemId: chapter.lessons.find((l) => l.items.length)
                ?.items[0]?.id,
              locked:
                chapterAccess.find((c) => c.chapterId === chapter.id)
                  ?.status === 'LOCKED',
            };
            const refs = chapter.lessons.flatMap((lesson) =>
              lesson.items.flatMap((item) =>
                item.type === 'QUIZ'
                  ? [
                      {
                        ...base,
                        quizId: item.quizId,
                        assessmentVersion: item.assessmentVersion,
                        lessonTitle: lesson.title,
                        itemId: lesson.items[0]?.id,
                      },
                    ]
                  : [],
              ),
            );
            const end = chapter.endSectionQuiz;
            return end
              ? [
                  ...refs,
                  {
                    ...base,
                    quizId: end.quizId,
                    assessmentVersion: end.assessmentVersion,
                    lessonTitle: null,
                    itemId: chapter.lessons.find((l) => l.items.length)
                      ?.items[0]?.id,
                  },
                ]
              : refs;
          }),
        }),
        ...(includeChapters && {
          chapterAccess: this.chapterSummary(
            enrollment,
            chapterAccess,
            completedLessons,
          ),
        }),
      },
      recentQuizzes: evidence.attempts
        .filter(({ result }) => result.quizType === 'GRADED')
        .map(({ result }) => recentQuiz(result))
        .sort(sortRecentQuizzes)
        .slice(0, 10),
    };
  }

  private async loadCourseProgress(
    enrollment: EnrollmentSnapshotData,
    context: CourseRequestContext,
  ) {
    const structure = await this.getStructure(enrollment, context);
    return this.readCourseProgress(enrollment, structure);
  }

  private async readCourseProgress(
    enrollment: EnrollmentSnapshotData,
    structure: LearningStructure,
    asOf = Infinity,
    manager?: EntityManager,
  ) {
    const [evidence, lessonCompletions] = await Promise.all([
      this.getEvidence(enrollment, structure, asOf, manager),
      this.lessonCompletions.list(enrollment, manager),
    ]);
    return this.summarizeCourseProgress(
      enrollment,
      structure,
      evidence,
      lessonCompletions.filter(
        ({ completedAt }) => completedAt.getTime() <= asOf,
      ),
    );
  }

  private summarizeCourseProgress(
    enrollment: EnrollmentSnapshotData,
    structure: LearningStructure,
    evidence: ProgressEvidence,
    lessonCompletions: LessonCompletion[],
  ) {
    const { courseId } = enrollment;
    const { completionPolicy } = structure;
    const courseLessons = this.orderedLessons(structure).map(
      ({ lesson }) => lesson,
    );
    const lessonIds = new Set(courseLessons.map(({ id }) => id));
    const finishedLessons = lessonCompletions.filter(
      ({ lessonId, completedAt, migrationCount }) =>
        lessonIds.has(lessonId) &&
        lessonCompletionValid(
          courseLessons.find(({ id }) => id === lessonId)!,
          completedAt,
          evidence,
          migrationCount,
        ),
    );
    const completedLessons = new Set(
      finishedLessons.map(({ lessonId }) => lessonId),
    );
    const requiredLessonItems = requiredLessonItemIds(completionPolicy);
    const requiredLessons = courseLessons.filter(({ items }) =>
      items.some(({ id }) => requiredLessonItems.has(id)),
    );
    const totalRequiredLessons = requiredLessons.length;
    const completedRequiredLessons = requiredLessons.filter(({ id }) =>
      completedLessons.has(id),
    ).length;
    const requiredIds = new Set(completionPolicy.requiredItemIds);
    const totalRequiredItems = requiredIds.size;
    const completedRequiredItems = [...requiredIds].filter((id) =>
      evidence.completedItems.has(id),
    ).length;
    const enrolledAt = Date.parse(enrollment.enrolledAt);
    const activityTimes = [
      ...evidence.activityTimes,
      ...finishedLessons.map(({ completedAt }) => completedAt),
    ];
    const updatedAt = this.latestTime(activityTimes, enrolledAt);
    const totalRequiredAssessments =
      completionPolicy.requiredAssessments.length;
    const passedAssessments = completionPolicy.requiredAssessments
      .map(evidence.passedAt)
      .filter((date) => date !== undefined);
    const chapterAccess = this.chapterAccess(structure, evidence);
    const courseComplete =
      completedRequiredLessons === totalRequiredLessons &&
      completedRequiredItems === totalRequiredItems &&
      passedAssessments.length === totalRequiredAssessments &&
      completionPolicy.chapterPolicies.every(({ chapterId }) =>
        chapterAccess.some(
          (chapter) =>
            chapter.chapterId === chapterId && chapter.status === 'COMPLETED',
        ),
      );
    let completedAt: string | null = null;
    if (courseComplete) {
      const completionTimes = [...passedAssessments];
      const requiredLessonIds = new Set(requiredLessons.map(({ id }) => id));
      completionTimes.push(
        ...finishedLessons
          .filter(({ lessonId }) => requiredLessonIds.has(lessonId))
          .map(({ completedAt }) => completedAt),
      );
      for (const [id, time] of evidence.completedItems) {
        if (requiredLessonItems.has(id)) completionTimes.push(time);
      }
      for (const policy of completionPolicy.chapterPolicies) {
        for (const assessment of policy.requiredAssessments) {
          const passedAt = evidence.passedAt(assessment);
          if (passedAt) completionTimes.push(passedAt);
        }
      }
      completedAt = this.latestTime(completionTimes, enrolledAt);
    }
    const assessmentRequirements = [
      ...completionPolicy.requiredAssessments,
      ...completionPolicy.chapterPolicies.flatMap(
        ({ requiredAssessments }) => requiredAssessments,
      ),
    ];
    const affectedIds = new Set(requiredLessonItems);
    for (const { item } of this.orderedItems(structure)) {
      if (
        item.type === 'QUIZ' &&
        assessmentRequirements.some(
          (assessment) =>
            assessment.quizId === item.quizId &&
            assessment.assessmentVersion === item.assessmentVersion,
        )
      )
        affectedIds.add(item.id);
    }
    const invalidatedRequired = [...affectedIds].map(
      (id) => evidence.itemStates.get(id)?.status,
    );
    const invalidatedStatus = invalidatedRequired.includes('RESET')
      ? 'RESET'
      : invalidatedRequired.includes('OUTDATED')
        ? 'OUTDATED'
        : null;
    const progress: CourseProgressData = {
      userId: enrollment.userId,
      certificateEnabled: completionPolicy.certificateEnabled,
      enrolledAt: enrollment.enrolledAt,
      courseId,
      enrollmentId: enrollment.enrollmentId,
      contentVersion: enrollment.contentVersion,
      status:
        invalidatedStatus ??
        (courseComplete
          ? 'COMPLETED'
          : activityTimes.length
            ? 'IN_PROGRESS'
            : 'NOT_STARTED'),
      completedRequiredItems,
      totalRequiredItems,
      progressPercent: totalRequiredItems
        ? (completedRequiredItems / totalRequiredItems) * 100
        : 0,
      completedRequiredLessons,
      totalRequiredLessons,
      lessonProgressPercent: totalRequiredLessons
        ? (completedRequiredLessons / totalRequiredLessons) * 100
        : 0,
      passedRequiredAssessments: passedAssessments.length,
      totalRequiredAssessments,
      completedAt,
      updatedAt,
    };
    return {
      structure,
      evidence,
      progress,
      completedLessons,
      finishedLessons,
      chapterAccess,
      lessonCompletions,
    };
  }

  async getCourseChapterAccess(
    courseId: string,
    context: CourseRequestContext,
  ): Promise<CourseChapterAccessData> {
    const enrollment = await this.findCourseEnrollment(courseId, context);
    const { chapterAccess, completedLessons } = await this.courseState(
      enrollment,
      context,
    );
    return this.chapterSummary(enrollment, chapterAccess, completedLessons);
  }

  private async courseState(
    enrollment: EnrollmentSnapshotData,
    context: CourseRequestContext,
  ) {
    // The batch endpoint reads the pinned outline and policy in one DB snapshot.
    const [[snapshot], migrations, completedLessons, items, attempts] =
      await Promise.all([
        this.course.structures([enrollment], context),
        this.migrations.list(enrollment.courseId),
        this.lessonCompletions.list(enrollment),
        this.completions.list(enrollment),
        this.assessments.list(enrollment),
      ]);
    if (!snapshot || !this.matchesVersion(enrollment, snapshot))
      throw apiError(
        'CONTENT_VERSION_MISMATCH',
        'The enrolled course version is unavailable',
      );
    const structure = applyItemMigrations(snapshot, enrollment, migrations);
    const evidence = progressEvidence(structure, items, attempts);
    return this.summarizeCourseProgress(
      enrollment,
      structure,
      evidence,
      completedLessons,
    );
  }

  async getPlayerProgress(
    courseId: string,
    context: CourseRequestContext,
    itemId?: string,
  ) {
    for await (const { enrollment, course } of this.course.enrolledCourses(
      context,
    )) {
      if (enrollment.courseId !== courseId) continue;
      const [state, checkpoint] = await Promise.all([
        this.courseState(enrollment, context),
        this.resumes.find(enrollment),
      ]);
      const {
        progress,
        structure,
        evidence,
        chapterAccess,
        lessonCompletions,
      } = state;
      const items = this.orderedItems(structure);
      const accessible = (index: number) =>
        index >= 0 &&
        this.canAccessItem(structure, evidence, items, index, chapterAccess);
      const saved = checkpoint
        ? items.findIndex(
            ({ item, lessonId }) =>
              item.id === checkpoint.learningItemId &&
              lessonId === checkpoint.lessonId,
          )
        : -1;
      const resume =
        checkpoint &&
        accessible(saved) &&
        (checkpoint.migrationCount ?? 0) >=
          (evidence.invalidatedGenerations.get(checkpoint.learningItemId) ?? 0)
          ? this.resumeData(enrollment, checkpoint)
          : null;
      const index = itemId
        ? items.findIndex(({ item }) => item.id === itemId)
        : resume
          ? saved
          : items.findIndex((_, i) => accessible(i));
      if (itemId && index < 0)
        throw apiError('NOT_FOUND', 'Item not found in this course');
      const active = accessible(index) ? items[index] : undefined;
      const chapter = structure.outline.chapters.find(
        (c) => c.id === active?.chapterId,
      );
      const lesson = chapter?.lessons.find((l) => l.id === active?.lessonId);
      const completion = lessonCompletions.find(
        (c) => c.lessonId === active?.lessonId,
      );
      const chapters = chapterAccess.map(
        ({ chapterId, status, reason, lessons }) => {
          const meta = structure.outline.chapters.find(
            (c) => c.id === chapterId,
          )!;
          return {
            id: chapterId,
            title: meta.title,
            endSectionQuiz: meta.endSectionQuiz,
            locked: status === 'LOCKED',
            lockReason: reason,
            completed: status === 'COMPLETED',
            lessons: lessons.map(({ id, title, items }) => ({
              id,
              title,
              items: items.map(({ id, title, type, required }) => ({
                id,
                title,
                type,
                required,
              })),
            })),
          };
        },
      );
      return {
        ...progress,
        player: {
          title: course.title,
          chapters,
          resume,
          locked: index >= 0 && !active,
          selected:
            active && chapter && lesson
              ? {
                  item: active.item,
                  chapterTitle: chapter.title,
                  lessonTitle: lesson.title,
                }
              : null,
          lessonProgress: lesson
            ? this.lessonProgress(
                enrollment,
                lesson,
                evidence,
                completion?.completedAt,
                completion?.migrationCount,
              )
            : null,
        },
      };
    }
    throw apiError('ENROLLMENT_REQUIRED', 'Course access is required');
  }

  private chapterSummary(
    enrollment: EnrollmentSnapshotData,
    chapters: ReturnType<ProgressService['chapterAccess']>,
    completedLessonIds: Set<string>,
  ): CourseChapterAccessData {
    return {
      courseId: enrollment.courseId,
      contentVersion: enrollment.contentVersion,
      chapters: chapters.map(({ lessons, ...access }) => {
        const totalLessons = lessons.length;
        const completedLessons = lessons.filter(({ id }) =>
          completedLessonIds.has(id),
        ).length;
        return {
          ...access,
          completedLessons,
          totalLessons,
          progressPercent: totalLessons
            ? (completedLessons / totalLessons) * 100
            : 0,
        };
      }),
    };
  }

  async completeItem(
    itemId: string,
    body: CompleteItemRequest,
    context: CourseRequestContext,
    query: LearningContentQuery = {},
  ): Promise<ItemProgressData> {
    let missingVersion = false;
    for await (const { enrollment, rawStructure } of this.contentCandidates(
      context,
      this.completionQuery(body, query),
    )) {
      if (!this.matchesVersion(enrollment, rawStructure)) {
        missingVersion = true;
        continue;
      }
      // Migration replaces content while preserving its original item ID.
      if (
        !this.orderedItems(rawStructure).some(({ item }) => item.id === itemId)
      )
        continue;
      const structure = await this.applyMigrations(enrollment, rawStructure);
      const items = this.orderedItems(structure);
      const index = items.findIndex(({ item }) => item.id === itemId);
      if (index === -1) continue;
      if (body.contentVersion !== enrollment.contentVersion) {
        throw apiError(
          'CONTENT_VERSION_MISMATCH',
          'Use the enrolled contentVersion',
        );
      }
      const { item } = items[index];
      if (item.type === 'QUIZ')
        throw apiError('FORBIDDEN', 'Quiz completion requires a graded result');

      const evidence = await this.requireItemAccess(
        enrollment,
        structure,
        items,
        index,
      );

      const result = await this.completions.complete(
        enrollment,
        itemId,
        {
          courseId: enrollment.courseId,
          migrationCount: evidence.migrationCount,
        },
        (manager) =>
          this.observeProgressCompletion(manager, enrollment, rawStructure),
      );
      return {
        learningItemId: itemId,
        contentVersion: enrollment.contentVersion,
        status: 'COMPLETED',
        completedAt: result.completedAt.toISOString(),
        invalidatedAt: result.invalidatedAt?.toISOString() ?? null,
        invalidationReason: result.invalidationReason ?? null,
      };
    }
    if (missingVersion)
      throw apiError(
        'CONTENT_VERSION_MISMATCH',
        'An enrolled content version is unavailable',
      );
    throw apiError('NOT_FOUND', 'Item not found in an enrolled course');
  }

  async getResume(
    courseId: string,
    context: CourseRequestContext,
  ): Promise<LearningResumeData | null> {
    const enrollment = await this.findCourseEnrollment(courseId, context);
    const checkpoint = await this.resumes.find(enrollment);
    if (!checkpoint) return null;

    const structure = await this.getStructure(enrollment, context);
    const migration = itemMigration(
      structure.migrations ?? [],
      checkpoint.learningItemId,
      enrollment.contentVersion,
      'REQUIRE_RECOMPLETION',
    );
    if (migration && (checkpoint.migrationCount ?? 0) < migration.generation) {
      const { item } = this.orderedItems(structure).find(
        ({ item }) => item.id === checkpoint.learningItemId,
      )!;
      checkpoint.positionSeconds = item.type === 'VIDEO' ? 0 : null;
    }
    await this.validateResumePosition(
      enrollment,
      checkpoint,
      context,
      structure,
    );
    return this.resumeData(enrollment, checkpoint);
  }

  async saveResume(
    courseId: string,
    body: SaveResumeRequest,
    context: CourseRequestContext,
  ): Promise<LearningResumeData> {
    const enrollment = await this.findCourseEnrollment(courseId, context);
    if (body.contentVersion !== enrollment.contentVersion)
      throw apiError(
        'CONTENT_VERSION_MISMATCH',
        'Use the enrolled contentVersion',
      );

    const structure = await this.validateResumePosition(
      enrollment,
      body,
      context,
    );
    const checkpoint = await this.resumes.save(enrollment, body, {
      courseId: enrollment.courseId,
      migrationCount: structure.migrations?.length ?? 0,
    });
    if (!checkpoint)
      throw apiError('REVISION_CONFLICT', 'Reload the latest checkpoint');
    return this.resumeData(enrollment, checkpoint);
  }

  private async findCourseEnrollment(
    courseId: string,
    context: CourseRequestContext,
  ) {
    for await (const enrollment of this.course.enrollments(context)) {
      if (enrollment.courseId.toLowerCase() === courseId.toLowerCase())
        return enrollment;
    }
    throw apiError('ENROLLMENT_REQUIRED', 'Course access is required');
  }

  private async validateResumePosition(
    enrollment: EnrollmentSnapshotData,
    {
      lessonId,
      learningItemId,
      positionSeconds,
    }: Pick<
      SaveResumeRequest,
      'lessonId' | 'learningItemId' | 'positionSeconds'
    >,
    context: CourseRequestContext,
    loadedStructure?: LearningStructure,
  ) {
    const structure =
      loadedStructure ?? (await this.getStructure(enrollment, context));
    const items = this.orderedItems(structure);
    const index = items.findIndex(
      ({ lessonId: parentId, item }) =>
        parentId.toLowerCase() === lessonId.toLowerCase() &&
        item.lessonId.toLowerCase() === parentId.toLowerCase() &&
        item.id.toLowerCase() === learningItemId.toLowerCase() &&
        item.courseId.toLowerCase() === enrollment.courseId.toLowerCase() &&
        item.contentVersion === enrollment.contentVersion,
    );
    if (index === -1)
      throw apiError(
        'INVALID_LESSON_RELATION',
        'Item does not belong to the lesson',
      );

    await this.requireItemAccess(enrollment, structure, items, index);
    const { item } = items[index];
    const validPosition =
      item.type === 'VIDEO'
        ? positionSeconds !== null &&
          positionSeconds >= 0 &&
          positionSeconds <= item.durationSeconds
        : positionSeconds === null;
    if (!validPosition)
      throw apiError('VALIDATION_ERROR', 'Position is invalid for the item');
    return structure;
  }

  private resumeData(
    { userId, courseId, contentVersion }: EnrollmentSnapshotData,
    {
      lessonId,
      learningItemId,
      positionSeconds,
      updatedAt,
      revision,
    }: Omit<
      LearningResumeData,
      'userId' | 'courseId' | 'contentVersion' | 'updatedAt'
    > & { updatedAt: Date },
  ): LearningResumeData {
    return {
      userId,
      courseId,
      contentVersion,
      lessonId,
      learningItemId,
      positionSeconds,
      updatedAt: updatedAt.toISOString(),
      revision,
    };
  }

  private orderedItems(structure: CourseLearningStructure) {
    return this.orderedLessons(structure).flatMap(({ lesson, chapterId }) =>
      lesson.items
        .toSorted((a, b) => a.order - b.order)
        .map((item) => ({ item, chapterId, lessonId: lesson.id })),
    );
  }

  private nextStep(
    structure: CourseLearningStructure,
    evidence: ProgressEvidence,
    completedLessons: Set<string>,
    checkpoint: LearningResume | null,
  ): LearningNextStep | null {
    const { completionPolicy } = structure;
    const chapters = this.chapterAccess(structure, evidence);
    const items = this.orderedItems(structure);
    const requiredIds = requiredLessonItemIds(completionPolicy);
    const { completedItems, passedAt } = evidence;
    const itemStep = (
      lessonId: string,
      learningItemId: string,
      positionSeconds: number | null = null,
    ): LearningNextStep => ({
      kind: 'LEARNING_ITEM',
      lessonId,
      learningItemId,
      positionSeconds,
    });

    if (checkpoint) {
      const index = items.findIndex(
        ({ lessonId, item }) =>
          lessonId === checkpoint.lessonId &&
          item.id === checkpoint.learningItemId,
      );
      if (
        index !== -1 &&
        !completedItems.has(checkpoint.learningItemId) &&
        this.canAccessItem(structure, evidence, items, index, chapters) &&
        (checkpoint.migrationCount ?? 0) >=
          (evidence.invalidatedGenerations.get(checkpoint.learningItemId) ?? 0)
      ) {
        return itemStep(
          checkpoint.lessonId,
          checkpoint.learningItemId,
          checkpoint.positionSeconds,
        );
      }
    }

    for (const chapter of chapters) {
      if (chapter.status === 'LOCKED') break;
      for (const lesson of chapter.lessons.toSorted(
        (a, b) => a.order - b.order,
      )) {
        const required = lesson.items.filter(({ id }) => requiredIds.has(id));
        const pending = required
          .toSorted((a, b) => a.order - b.order)
          .find(({ id }) => !completedItems.has(id));
        if (pending) return itemStep(lesson.id, pending.id);
        if (required.length && !completedLessons.has(lesson.id))
          return { kind: 'COMPLETE_LESSON', lessonId: lesson.id };
      }
      const policy = completionPolicy.chapterPolicies.find(
        ({ chapterId }) => chapterId === chapter.chapterId,
      );
      const assessment = policy?.requiredAssessments.find(
        (row) => !passedAt(row),
      );
      if (assessment)
        return {
          kind: 'QUIZ',
          quizId: assessment.quizId,
          assessmentVersion: assessment.assessmentVersion,
        };
    }

    const assessment = completionPolicy.requiredAssessments.find(
      (row) => !passedAt(row),
    );
    return assessment
      ? {
          kind: 'QUIZ',
          quizId: assessment.quizId,
          assessmentVersion: assessment.assessmentVersion,
        }
      : null;
  }

  private async requireItemAccess(
    enrollment: EnrollmentSnapshotData,
    structure: CourseLearningStructure,
    items: ReturnType<ProgressService['orderedItems']>,
    index: number,
  ) {
    const evidence = await this.getEvidence(enrollment, structure);
    if (!this.canAccessItem(structure, evidence, items, index))
      throw apiError(
        'PREREQUISITE_NOT_COMPLETED',
        'Complete the previous requirements first',
      );
    return evidence;
  }

  private canAccessItem(
    structure: CourseLearningStructure,
    evidence: ProgressEvidence,
    items: ReturnType<ProgressService['orderedItems']>,
    index: number,
    chapters = this.chapterAccess(structure, evidence),
  ): boolean {
    const { chapterId } = items[index];
    if (
      chapters.some(
        (chapter) =>
          chapter.chapterId === chapterId && chapter.status === 'LOCKED',
      )
    )
      return false;
    if (structure.completionPolicy.sequence !== 'SEQUENTIAL') return true;
    const requiredIds = requiredLessonItemIds(structure.completionPolicy);
    return items
      .slice(0, index)
      .every(
        ({ item }) =>
          !requiredIds.has(item.id) || evidence.completedItems.has(item.id),
      );
  }

  private orderedLessons({ outline }: CourseLearningStructure) {
    return outline.chapters
      .toSorted((a, b) => a.order - b.order)
      .flatMap(({ id: chapterId, lessons }) =>
        lessons
          .toSorted((a, b) => a.order - b.order)
          .map((lesson) => ({ lesson, chapterId })),
      );
  }

  private completionQuery(
    body: CompleteItemRequest,
    query: LearningContentQuery,
  ) {
    if (
      query.contentVersion !== undefined &&
      query.contentVersion !== body.contentVersion
    )
      throw apiError(
        'CONTENT_VERSION_MISMATCH',
        'Query and completion versions must match',
      );
    return { ...query, contentVersion: body.contentVersion };
  }

  private async *contentCandidates(
    context: CourseRequestContext,
    query: LearningContentQuery,
  ) {
    if (!query.courseId) {
      yield* courseContentSearch(
        this.course.enrollments(context),
        (enrollment) => this.course.structure(enrollment, context),
      );
      return;
    }
    const courseId = query.courseId.toLowerCase();
    // Fetch the hinted snapshot while authorizing. Capture failure immediately
    // and only use the result after the current enrollment has been checked.
    const pending =
      query.contentVersion === undefined
        ? undefined
        : this.pinnedStructure(
            { courseId, contentVersion: query.contentVersion },
            context,
          ).then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          );
    const enrollment = await this.findCourseEnrollment(courseId, context);
    if (
      query.contentVersion !== undefined &&
      query.contentVersion !== enrollment.contentVersion
    )
      throw apiError(
        'CONTENT_VERSION_MISMATCH',
        'Use the enrolled contentVersion',
      );
    const result = await pending;
    if (result && 'error' in result) throw result.error;
    const rawStructure = result
      ? result.value
      : await this.pinnedStructure(enrollment, context);
    yield { enrollment, rawStructure };
  }

  private async findLesson(
    lessonId: string,
    context: CourseRequestContext,
    query: LearningContentQuery = {},
  ) {
    let enrolled = false;
    for await (const { enrollment, rawStructure } of this.contentCandidates(
      context,
      query,
    )) {
      enrolled = true;
      // Item migrations do not move or rename lessons. Only the matching
      // course needs a database read for its current migration evidence.
      if (
        !this.orderedLessons(rawStructure).some(
          ({ lesson }) => lesson.id.toLowerCase() === lessonId.toLowerCase(),
        )
      )
        continue;
      const structure = await this.applyMigrations(enrollment, rawStructure);
      const lessons = this.orderedLessons(structure);
      const index = lessons.findIndex(
        ({ lesson }) => lesson.id.toLowerCase() === lessonId.toLowerCase(),
      );
      if (index === -1) continue;
      if (!this.matchesVersion(enrollment, structure)) {
        throw apiError(
          'CONTENT_VERSION_MISMATCH',
          'The enrolled course version is unavailable',
        );
      }
      return {
        enrollment,
        structure,
        rawStructure,
        ...lessons[index],
        earlierLessons: lessons.slice(0, index),
      };
    }
    if (!enrolled)
      throw apiError('ENROLLMENT_REQUIRED', 'Course access is required');
    throw apiError('NOT_FOUND', 'Lesson not found in an enrolled course');
  }

  private lessonProgress(
    enrollment: EnrollmentSnapshotData,
    lesson: LessonOutline,
    evidence: ProgressEvidence,
    completedAt?: Date,
    migrationCount = 0,
  ): LessonProgressData {
    const { userId, courseId, contentVersion } = enrollment;
    const items = lesson.items
      .toSorted((a, b) => a.order - b.order)
      .map(({ id }): ItemProgressData => {
        return evidence.itemStates.get(id)!;
      });
    const validCompletion = lessonCompletionValid(
      lesson,
      completedAt,
      evidence,
      migrationCount,
    );
    const invalidated = items.filter(({ learningItemId }) =>
      evidence.requiredItemIds.has(learningItemId),
    );
    const invalidatedStatus = invalidated.some(
      ({ status }) => status === 'RESET',
    )
      ? 'RESET'
      : invalidated.some(({ status }) => status === 'OUTDATED') ||
          (completedAt &&
            !validCompletion &&
            lessonInvalidatedAt(lesson, evidence))
        ? 'OUTDATED'
        : null;
    return {
      userId,
      courseId,
      lessonId: lesson.id,
      contentVersion,
      status:
        invalidatedStatus ??
        (validCompletion
          ? 'COMPLETED'
          : items.some(({ status }) => status === 'COMPLETED')
            ? 'IN_PROGRESS'
            : 'NOT_STARTED'),
      completedAt: completedAt?.toISOString() ?? null,
      items,
    };
  }

  private chapterAccess(
    { outline, completionPolicy }: CourseLearningStructure,
    { completedItems, passedAt }: ProgressEvidence,
  ): Array<
    Pick<
      ChapterAccessData,
      'chapterId' | 'order' | 'contentVersion' | 'status' | 'reason'
    > & {
      lessons: LessonOutline[];
    }
  > {
    const policies = new Map(
      completionPolicy.chapterPolicies.map((policy) => [
        policy.chapterId,
        policy,
      ]),
    );
    let unlocked = true;
    return outline.chapters
      .toSorted((a, b) => a.order - b.order)
      .map(({ id, order, lessons }) => {
        const chapter = {
          chapterId: id,
          order,
          contentVersion: outline.contentVersion,
          lessons,
        };
        if (!unlocked)
          return {
            ...chapter,
            status: 'LOCKED',
            reason: 'PREVIOUS_CHAPTER_NOT_COMPLETED',
          };

        const policy = policies.get(id);
        if (!policy) return { ...chapter, status: 'UNLOCKED', reason: null };

        const completed =
          policy.requiredAssessments.every((assessment) =>
            passedAt(assessment),
          ) &&
          policy.requiredItemIds.every((itemId) => completedItems.has(itemId));
        unlocked = completed;
        return {
          ...chapter,
          status: completed ? 'COMPLETED' : 'UNLOCKED',
          reason: null,
        };
      });
  }

  private async getEvidence(
    enrollment: EnrollmentSnapshotData,
    structure: LearningStructure,
    asOf = Infinity,
    manager?: EntityManager,
  ): Promise<ProgressEvidence> {
    const [completions, attempts] = await Promise.all([
      this.completions.list(enrollment, manager),
      this.assessments.list(enrollment, manager),
    ]);
    return progressEvidence(
      structure,
      completions.filter(({ completedAt }) => completedAt.getTime() <= asOf),
      attempts.filter(({ gradedAt }) => gradedAt.getTime() <= asOf),
    );
  }

  private latestLearningActivity(
    evidence: ProgressEvidence,
    lessons: LessonCompletion[],
    resume: Pick<LearningResume, 'updatedAt'> | null,
    asOf = Infinity,
  ) {
    const times = [
      ...evidence.learningActivityTimes,
      ...lessons.map(({ completedAt }) => completedAt),
    ];
    if (resume) times.push(resume.updatedAt);
    const observed = times.filter((date) => date.getTime() <= asOf);
    return observed.length ? this.latestTime(observed, -Infinity) : null;
  }

  private latestTime(times: Date[], startingAt: number): string {
    const time = times.reduce(
      (latest, date) => Math.max(latest, date.getTime()),
      startingAt,
    );
    return new Date(time).toISOString();
  }

  // Course reads outline and policy together on the batch path, even for one version.
  private async pinnedStructure(
    snapshot: Pick<EnrollmentSnapshotData, 'courseId' | 'contentVersion'>,
    context: CourseRequestContext,
  ) {
    const [structure] = await this.course.structures([snapshot], context);
    if (!structure)
      throw apiError('SERVICE_UNAVAILABLE', 'Missing course structure');
    return structure;
  }

  private async getStructure(
    enrollment: EnrollmentSnapshotData,
    context: CourseRequestContext,
  ): Promise<LearningStructure> {
    const structure = await this.pinnedStructure(enrollment, context);
    if (!this.matchesVersion(enrollment, structure)) {
      throw apiError(
        'CONTENT_VERSION_MISMATCH',
        'The enrolled course version is unavailable',
      );
    }
    return this.applyMigrations(enrollment, structure);
  }

  private async applyMigrations(
    enrollment: EnrollmentSnapshotData,
    structure: CourseLearningStructure,
    asOf = Infinity,
    manager?: EntityManager,
  ) {
    return applyItemMigrations(
      structure,
      enrollment,
      (await this.migrations.list(enrollment.courseId, manager)).filter(
        ({ appliedAt }) => appliedAt.getTime() <= asOf,
      ),
    );
  }

  private matchesVersion(
    enrollment: EnrollmentSnapshotData,
    structure: CourseLearningStructure,
  ): boolean {
    const { outline, completionPolicy } = structure;
    if (
      outline.courseId !== enrollment.courseId ||
      completionPolicy.courseId !== enrollment.courseId
    ) {
      throw apiError(
        'SERVICE_UNAVAILABLE',
        'Course returned the wrong learning structure',
      );
    }
    return (
      outline.contentVersion === enrollment.contentVersion &&
      completionPolicy.contentVersion === enrollment.contentVersion
    );
  }
}
