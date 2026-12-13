import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type {
  AuthUser,
  CourseCompletionPolicy,
  ChapterCompletionPolicy,
  UpdateCompletionPolicyRequest,
} from '@lms/contracts';
import { In, IsNull, Repository } from 'typeorm';
import { Enrollment } from '../enrollments/entities/enrollment.entity';
import { Chapter } from '../chapters/entities/chapter.entity';
import { Course } from '../courses/entities/course.entity';
import { CourseRevision } from '../course-revisions/entities/course-revision.entity';
import { LearningItem } from '../learning-items/entities/learning-item.entity';
import { Lesson } from '../lessons/entities/lesson.entity';
import { CompletionPolicy } from './entities/completion-policy.entity';

@Injectable()
export class CompletionPolicyService {
  constructor(
    @InjectRepository(CompletionPolicy)
    private readonly policies: Repository<CompletionPolicy>,
    @InjectRepository(Course) private readonly courses: Repository<Course>,
    @InjectRepository(CourseRevision)
    private readonly revisions: Repository<CourseRevision>,
    @InjectRepository(Chapter)
    private readonly chapters: Repository<Chapter>,
    @InjectRepository(Lesson)
    private readonly lessons: Repository<Lesson>,
    @InjectRepository(LearningItem)
    private readonly items: Repository<LearningItem>,
  ) {}

  async get(courseId: string, user: AuthUser): Promise<CourseCompletionPolicy> {
    const course = await this.findReadableCourse(courseId, user);
    return this.getForCourse(course);
  }

  async getRevisionPolicy(
    revisionId: string,
    user: AuthUser,
  ): Promise<CourseCompletionPolicy> {
    const { course, revision } = await this.findPolicyRevision(
      revisionId,
      user,
      true,
    );
    if (revision.status === 'PUBLISHED' && revision.contentVersion !== null)
      return this.getForInternal(course.id, revision.contentVersion);
    const { items, chapters, lessons } = await this.loadContent(
      course.id,
      revision.id,
    );
    const defaults = this.toContract(
      course,
      this.defaultPolicy(
        { ...course, contentVersion: revision.baseContentVersion },
        items,
        chapters,
        lessons,
      ),
    );
    const stored = revision.completionPolicy;
    if (!stored) return defaults;
    return {
      ...stored,
      requiredItemIds: defaults.requiredItemIds,
      chapterPolicies: defaults.chapterPolicies.map((chapter) => ({
        ...chapter,
        requiredAssessments:
          stored.chapterPolicies.find(
            ({ chapterId }) => chapterId === chapter.chapterId,
          )?.requiredAssessments ?? chapter.requiredAssessments,
      })),
    };
  }

  async updateRevisionPolicy(
    revisionId: string,
    dto: UpdateCompletionPolicyRequest,
    user: AuthUser,
  ): Promise<CourseCompletionPolicy> {
    const { course, revision } = await this.findPolicyRevision(
      revisionId,
      user,
    );
    if (!['DRAFT', 'REJECTED'].includes(revision.status))
      throw new ConflictException({
        code: 'INVALID_COURSE_TRANSITION',
        message: 'Only draft or rejected revisions can be edited',
        details: {},
      });
    if (revision.version !== dto.expectedVersion)
      throw this.versionConflict(dto.expectedVersion, revision.version);

    const content = await this.loadContent(course.id, revision.id);
    const completionPolicy = this.buildPolicy(
      course.id,
      revision.baseContentVersion,
      dto,
      content,
    );
    const result = await this.revisions.update(
      {
        id: revision.id,
        version: dto.expectedVersion,
        status: revision.status,
      },
      { completionPolicy, version: dto.expectedVersion + 1 },
    );
    if (!result.affected) {
      const latest = await this.revisions.findOneByOrFail({ id: revision.id });
      throw this.versionConflict(dto.expectedVersion, latest.version);
    }
    return completionPolicy;
  }

  private async findPolicyRevision(
    revisionId: string,
    user: AuthUser,
    allowAdmin = false,
  ) {
    const adminPreview = allowAdmin && user.role === 'ADMIN';
    if (
      user.status !== 'ACTIVE' ||
      (!adminPreview && user.role !== 'INSTRUCTOR')
    )
      throw new ForbiddenException('Active instructor account required');
    const revision = await this.revisions.findOneBy({ id: revisionId });
    if (!revision) throw new NotFoundException('Course revision not found');
    const course = await this.courses.findOneBy({ id: revision.courseId });
    if (!course) throw new NotFoundException('Course not found');
    if (!adminPreview && course.instructorId !== user.id)
      throw new ForbiddenException('Course ownership required');
    return { course, revision };
  }

  async getForSnapshots(
    snapshots: {
      course: Course;
      contentVersion: number;
      chapters: Chapter[];
      lessons: Lesson[];
      items: LearningItem[];
    }[],
  ): Promise<CourseCompletionPolicy[]> {
    if (!snapshots.length) return [];
    const policies = await this.policies.findBy(
      snapshots.map(({ course, contentVersion }) => ({
        courseId: course.id,
        contentVersion,
      })),
    );
    return snapshots.map(
      ({ course, contentVersion, chapters, lessons, items }) => {
        const policy = policies.find(
          (p) =>
            p.courseId === course.id && p.contentVersion === contentVersion,
        );
        return this.toContract(
          course,
          policy ??
            this.defaultPolicy(
              { ...course, contentVersion },
              items,
              chapters,
              lessons,
            ),
        );
      },
    );
  }

  async getForInternal(
    courseId: string,
    contentVersion: number,
  ): Promise<CourseCompletionPolicy> {
    const course = await this.courses.findOneBy({ id: courseId });
    if (!course) throw new NotFoundException('Course not found');
    if (contentVersion > course.contentVersion)
      throw new ConflictException({
        code: 'CONTENT_VERSION_UNAVAILABLE',
        message: 'Requested course content version is not available',
        details: {
          courseId,
          contentVersion,
          currentVersion: course.contentVersion,
        },
      });
    const revision = await this.revisions.findOneBy({
      courseId,
      contentVersion,
      status: 'PUBLISHED',
    });
    if (
      !revision &&
      contentVersion !==
        (course.initialPublishedContentVersion ??
          (course.publishedRevisionId ? undefined : course.contentVersion))
    )
      throw new ConflictException({
        code: 'CONTENT_VERSION_UNAVAILABLE',
        message: 'No published snapshot exists for the requested version',
      });
    const policy = await this.policies.findOneBy({ courseId, contentVersion });
    const content = await this.loadContent(courseId, revision?.id);
    if (policy) return this.toContract(course, policy);
    return this.toContract(
      { ...course, contentVersion },
      this.defaultPolicy(
        { ...course, contentVersion },
        content.items,
        content.chapters,
        content.lessons,
      ),
    );
  }

  private async getForCourse(course: Course): Promise<CourseCompletionPolicy> {
    const { id: courseId } = course;
    const policy = await this.policies.findOneBy({
      courseId,
      contentVersion: course.contentVersion,
    });
    const content = await this.loadContent(
      courseId,
      course.publishedRevisionId ?? undefined,
    );
    if (policy) return this.toContract(course, policy);
    return this.toContract(
      course,
      this.defaultPolicy(
        course,
        content.items,
        content.chapters,
        content.lessons,
      ),
    );
  }

  async update(
    courseId: string,
    dto: UpdateCompletionPolicyRequest,
    user: AuthUser,
  ): Promise<CourseCompletionPolicy> {
    const course = await this.assertEditableCourse(courseId, user);
    if (course.version !== dto.expectedVersion)
      throw this.versionConflict(dto.expectedVersion, course.version);
    const nextContentVersion = course.contentVersion + 1;
    const content = await this.loadContent(courseId);
    const policy = this.policies.create(
      this.buildPolicy(courseId, nextContentVersion, dto, content),
    );
    const saved = await this.policies.manager.transaction(async (manager) => {
      const result = await manager.update(
        Course,
        { id: courseId, version: dto.expectedVersion },
        {
          version: dto.expectedVersion + 1,
          contentVersion: nextContentVersion,
        },
      );
      if (!result.affected)
        throw this.versionConflict(
          dto.expectedVersion,
          dto.expectedVersion + 1,
        );
      return manager.save(CompletionPolicy, policy);
    });
    return this.toContract(
      { ...course, contentVersion: nextContentVersion },
      saved,
    );
  }

  private buildPolicy(
    courseId: string,
    contentVersion: number,
    dto: UpdateCompletionPolicyRequest,
    {
      chapters,
      lessons,
      items,
    }: { chapters: Chapter[]; lessons: Lesson[]; items: LearningItem[] },
  ): CourseCompletionPolicy {
    this.validateAssessments(dto.requiredAssessments, items, chapters);
    return {
      courseId,
      contentVersion,
      requiredItemIds: items
        .filter((item) => item.required)
        .map((item) => item.id),
      requiredAssessments: dto.requiredAssessments,
      chapterPolicies: this.buildChapterPolicies(
        dto.chapterPolicies,
        chapters,
        lessons,
        items,
      ),
      sequence: dto.sequence,
      assessmentRule: 'ANY_PASSED_ATTEMPT_SAME_VERSION',
      certificateEnabled: dto.certificateEnabled,
    };
  }

  private validateAssessments(
    assessments: UpdateCompletionPolicyRequest['requiredAssessments'],
    items: LearningItem[],
    chapters: Chapter[] = [],
  ): void {
    const quizItems = new Map(
      items
        .filter((item) => item.type === 'QUIZ' && item.quizId)
        .map((item) => [item.quizId!, item]),
    );
    const seen = new Set<string>();
    for (const assessment of assessments) {
      if (seen.has(assessment.quizId))
        throw this.requirementsConflict(
          'Each required assessment quizId must be unique',
        );
      seen.add(assessment.quizId);
      const item = quizItems.get(assessment.quizId);
      const sectionQuiz = chapters.some(
        (chapter) =>
          chapter.endSectionQuiz?.quizId === assessment.quizId &&
          chapter.endSectionQuiz.assessmentVersion ===
            assessment.assessmentVersion,
      );
      if (
        (!item || item.assessmentVersion !== assessment.assessmentVersion) &&
        !sectionQuiz
      )
        throw this.requirementsConflict(
          'Required assessment must reference a quiz item in this course with the same assessmentVersion',
        );
    }
  }

  private buildChapterPolicies(
    requested: UpdateCompletionPolicyRequest['chapterPolicies'],
    chapters: Chapter[],
    lessons: Lesson[],
    items: LearningItem[],
  ): ChapterCompletionPolicy[] {
    const chapterIds = new Set<string>();
    return requested.map((policy) => {
      if (chapterIds.has(policy.chapterId))
        throw this.requirementsConflict(
          'Each chapter policy must use a unique chapterId',
        );
      chapterIds.add(policy.chapterId);
      const chapter = chapters.find((value) => value.id === policy.chapterId);
      if (!chapter)
        throw this.requirementsConflict(
          'Chapter policy must reference a chapter in this course',
        );
      const lessonIds = new Set(
        lessons
          .filter((lesson) => lesson.chapterId === chapter.id)
          .map((lesson) => lesson.id),
      );
      const chapterItems = items.filter((item) => lessonIds.has(item.lessonId));
      this.validateAssessments(policy.requiredAssessments, chapterItems, [
        chapter,
      ]);
      return {
        chapterId: chapter.id,
        requiredItemIds: chapterItems
          .filter((item) => item.required)
          .map((item) => item.id),
        requiredAssessments: policy.requiredAssessments,
      };
    });
  }

  private async loadContent(
    courseId: string,
    revisionId?: string,
  ): Promise<{
    chapters: Chapter[];
    lessons: Lesson[];
    items: LearningItem[];
  }> {
    const [chapters, lessons, items] = await Promise.all([
      this.chapters.find({
        where: { courseId, revisionId: revisionId ?? IsNull() },
        order: { order: 'ASC' },
      }),
      this.lessons.find({
        where: { courseId, revisionId: revisionId ?? IsNull() },
        order: { order: 'ASC' },
      }),
      this.items.find({
        where: { courseId, revisionId: revisionId ?? IsNull() },
        order: { order: 'ASC' },
      }),
    ]);
    return { chapters, lessons, items };
  }

  private defaultPolicy(
    course: Course,
    items: LearningItem[],
    chapters: Chapter[],
    lessons: Lesson[],
  ): CompletionPolicy {
    const chapterPolicies = chapters.map((chapter) => {
      const lessonIds = new Set(
        lessons
          .filter((lesson) => lesson.chapterId === chapter.id)
          .map((lesson) => lesson.id),
      );
      return {
        chapterId: chapter.id,
        requiredItemIds: items
          .filter((item) => lessonIds.has(item.lessonId) && item.required)
          .map((item) => item.id),
        requiredAssessments: chapter.endSectionQuiz
          ? [chapter.endSectionQuiz]
          : [],
      };
    });
    return {
      courseId: course.id,
      contentVersion: course.contentVersion,
      requiredItemIds: items
        .filter((item) => item.required)
        .map((item) => item.id),
      requiredAssessments: [],
      chapterPolicies,
      sequence: 'FREE',
      assessmentRule: 'ANY_PASSED_ATTEMPT_SAME_VERSION',
      certificateEnabled: false,
      updatedAt: new Date(),
    };
  }

  private toContract(
    course: Course,
    policy: CompletionPolicy,
  ): CourseCompletionPolicy {
    return {
      courseId: course.id,
      contentVersion: policy.contentVersion,
      requiredItemIds: policy.requiredItemIds,
      requiredAssessments: policy.requiredAssessments,
      chapterPolicies: policy.chapterPolicies,
      sequence: policy.sequence,
      assessmentRule: policy.assessmentRule,
      certificateEnabled: policy.certificateEnabled,
    };
  }

  private async findReadableCourse(
    courseId: string,
    user: AuthUser,
  ): Promise<Course> {
    const course = await this.courses.findOneBy({ id: courseId });
    if (!course) throw new NotFoundException('Course not found');
    if (
      user.role !== 'ADMIN' &&
      course.instructorId !== user.id &&
      course.status !== 'PUBLISHED'
    )
      throw new ForbiddenException('Enrollment or course ownership required');
    {
      const manager = user.role === 'ADMIN' || course.instructorId === user.id;
      if (course.instructorId.toLowerCase() === user.id.toLowerCase())
        return course;
      if (course.status !== 'PUBLISHED' && manager) return course;
      const enrollment = await this.policies.manager.findOneBy(Enrollment, {
        courseId,
        userId: user.id,
        status: In(['ACTIVE', 'COMPLETED']),
      });
      if (!enrollment) {
        if (manager) return course;
        throw new ForbiddenException('Enrollment required');
      }
      const contentVersion = enrollment.contentVersion;
      if (
        !Number.isSafeInteger(contentVersion) ||
        contentVersion < 1 ||
        contentVersion > course.contentVersion
      )
        throw new ConflictException({
          code: 'CONTENT_VERSION_MISMATCH',
          message: 'The enrolled course content version is unavailable',
          details: {},
        });
      const revision = await this.revisions.findOneBy({
        courseId,
        contentVersion,
        status: 'PUBLISHED',
      });
      const originalVersion =
        course.initialPublishedContentVersion ??
        (course.publishedRevisionId ? undefined : course.contentVersion);
      if (!revision && contentVersion !== originalVersion)
        throw new ConflictException({
          code: 'CONTENT_VERSION_MISMATCH',
          message: 'The enrolled course content version is unavailable',
          details: {},
        });
      return Object.assign(new Course(), course, {
        contentVersion,
        publishedRevisionId: revision?.id ?? null,
      });
    }
  }

  private async assertEditableCourse(
    courseId: string,
    user: AuthUser,
  ): Promise<Course> {
    if (user.role !== 'INSTRUCTOR' || user.status !== 'ACTIVE')
      throw new ForbiddenException('Active instructor account required');
    const course = await this.courses.findOneBy({ id: courseId });
    if (!course) throw new NotFoundException('Course not found');
    if (course.instructorId !== user.id)
      throw new ForbiddenException('Course ownership required');
    if (!['DRAFT', 'REJECTED'].includes(course.status))
      throw new ConflictException({
        code: 'INVALID_COURSE_TRANSITION',
        message: 'Published or in-review course cannot be updated directly',
        details: {},
      });
    return course;
  }

  private requirementsConflict(message: string): ConflictException {
    return new ConflictException({
      code: 'INVALID_COURSE_REQUIREMENTS',
      message,
      details: {},
    });
  }
  private versionConflict(
    expectedVersion: number,
    currentVersion: number,
  ): ConflictException {
    return new ConflictException({
      code: 'VERSION_CONFLICT',
      message: 'Course was changed by another request',
      details: { expectedVersion, currentVersion },
    });
  }
}
