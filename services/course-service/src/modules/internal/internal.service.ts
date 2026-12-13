import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type {
  CourseAccessData,
  CourseAccessQuery,
  CourseContentReference,
  CourseContentReferenceQuery,
  CourseLearningStructure,
  CourseCompletionPolicy,
  ContentVersionQuery,
} from '@lms/contracts';
import { In, IsNull, Repository } from 'typeorm';
import { Chapter } from '../chapters/entities/chapter.entity';
import { chapterData } from '../chapters/chapters.service';
import { CompletionPolicyService } from '../completion-policy/completion-policy.service';
import { Course } from '../courses/entities/course.entity';
import { CourseRevision } from '../course-revisions/entities/course-revision.entity';
import { Enrollment } from '../enrollments/entities/enrollment.entity';
import { LearningItem } from '../learning-items/entities/learning-item.entity';
import { learningItemData } from '../learning-items/learning-items.service';
import { Lesson } from '../lessons/entities/lesson.entity';
import { lessonData } from '../lessons/lessons.service';

@Injectable()
export class InternalService {
  constructor(
    @InjectRepository(Course)
    private readonly courses: Repository<Course>,
    @InjectRepository(CourseRevision)
    private readonly revisions: Repository<CourseRevision>,
    @InjectRepository(Chapter)
    private readonly chapters: Repository<Chapter>,
    @InjectRepository(Lesson)
    private readonly lessons: Repository<Lesson>,
    @InjectRepository(LearningItem)
    private readonly items: Repository<LearningItem>,
    @InjectRepository(Enrollment)
    private readonly enrollments: Repository<Enrollment>,
    private readonly completionPolicies: CompletionPolicyService,
  ) {}

  async checkCourseAccess(query: CourseAccessQuery): Promise<CourseAccessData> {
    const course = await this.courses.findOneBy({ id: query.courseId });
    if (!course) throw new NotFoundException('Course not found');
    if (
      course.status !== 'PUBLISHED' ||
      course.moderationStatus === 'SUSPENDED'
    )
      return { allowed: false, reason: 'COURSE_NOT_PUBLISHED' };
    if (course.instructorId.toLowerCase() === query.userId.toLowerCase())
      return { allowed: false, reason: 'ENROLLMENT_REQUIRED' };

    if (query.learningItemId) {
      const item = await this.items.findOneBy({
        id: query.learningItemId,
        courseId: query.courseId,
      });
      if (!item) throw new NotFoundException('Learning item not found');
    }

    const enrollment = await this.enrollments.findOne({
      where: {
        userId: query.userId,
        courseId: query.courseId,
        status: In(['ACTIVE', 'COMPLETED']),
      },
    });
    if (!enrollment) return { allowed: false, reason: 'ENROLLMENT_REQUIRED' };
    return {
      allowed: true,
      enrollmentId: enrollment.id,
      contentVersion: enrollment.contentVersion,
      enrolledAt: enrollment.enrolledAt.toISOString(),
    };
  }

  async getContentReference(
    quizId: string,
    query: CourseContentReferenceQuery,
  ): Promise<CourseContentReference> {
    const { outline, completionPolicy: policy } =
      await this.getLearningStructure(query.courseId, query);
    const course = await this.courses.findOneBy({ id: query.courseId });
    if (!course) throw new NotFoundException('Course not found');
    const references: CourseContentReference[] = [];
    for (const chapter of outline.chapters) {
      const chapterPolicy = policy.chapterPolicies.find(
        (value) => value.chapterId === chapter.id,
      );
      const requiredAssessment = (assessmentVersion: number) =>
        [
          ...policy.requiredAssessments,
          ...(chapterPolicy?.requiredAssessments ?? []),
        ].some(
          (value) =>
            value.quizId === quizId &&
            value.assessmentVersion === assessmentVersion,
        );
      const base = {
        courseId: course.id,
        chapterId: chapter.id,
        quizId,
        instructorId: course.instructorId,
        contentVersion: outline.contentVersion,
        published:
          outline.revisionId !== course.id || course.status === 'PUBLISHED',
      };
      if (chapter.endSectionQuiz?.quizId === quizId) {
        const assessmentVersion = chapter.endSectionQuiz.assessmentVersion;
        references.push({
          ...base,
          placement: 'SECTION_END',
          lessonId: null,
          learningItemId: null,
          assessmentVersion,
          requiredForCompletion: requiredAssessment(assessmentVersion),
        });
      }
      for (const lesson of chapter.lessons) {
        for (const item of lesson.items) {
          if (item.type !== 'QUIZ' || item.quizId !== quizId) continue;
          references.push({
            ...base,
            placement: 'LESSON',
            lessonId: lesson.id,
            learningItemId: item.id,
            assessmentVersion: item.assessmentVersion,
            requiredForCompletion:
              requiredAssessment(item.assessmentVersion) ||
              policy.requiredItemIds.includes(item.id) ||
              (chapterPolicy?.requiredItemIds.includes(item.id) ?? false),
          });
        }
      }
    }
    if (!references.length)
      throw new NotFoundException(
        'Quiz content reference not found in requested snapshot',
      );
    if (references.length !== 1)
      throw new ConflictException({
        code: 'REVISION_CONFLICT',
        message: 'Quiz has multiple references in the requested snapshot',
        details: {},
      });
    return references[0]!;
  }

  async getLearningStructures(
    requests: CourseContentReferenceQuery[],
  ): Promise<CourseLearningStructure[]> {
    if (!requests.length) return [];
    const keys = requests.map(({ courseId, contentVersion }) => ({
      courseId: courseId.toLowerCase(),
      contentVersion,
    }));
    const [courses, revisions] = await Promise.all([
      this.courses.findBy({ id: In(keys.map((k) => k.courseId)) }),
      this.revisions.findBy(
        keys.map((k) => ({ ...k, status: 'PUBLISHED' as const })),
      ),
    ]);
    const selected = keys.map(({ courseId, contentVersion }) => {
      const course = courses.find((c) => c.id === courseId);
      if (!course) throw new NotFoundException('Course not found');
      const revision = revisions.find(
        (r) => r.courseId === courseId && r.contentVersion === contentVersion,
      );
      const initial =
        course.initialPublishedContentVersion ??
        (course.publishedRevisionId ? undefined : course.contentVersion);
      if (
        contentVersion > course.contentVersion ||
        (!revision && contentVersion !== initial)
      )
        throw new ConflictException({
          code: 'CONTENT_VERSION_UNAVAILABLE',
          message: 'No published snapshot exists for the requested version',
        });
      return { course, contentVersion, revisionId: revision?.id ?? null };
    });
    const where = selected.map(({ course, revisionId }) => ({
      courseId: course.id,
      revisionId: revisionId ?? IsNull(),
    }));
    const [chapters, lessons, items] = await Promise.all([
      this.chapters.find({ where, order: { order: 'ASC' } }),
      this.lessons.find({ where, order: { order: 'ASC' } }),
      this.items.find({ where, order: { order: 'ASC' } }),
    ]);
    const snapshots = selected.map((snapshot) => {
      const belongs = (row: Chapter | Lesson | LearningItem) =>
        row.courseId === snapshot.course.id &&
        (row.revisionId ?? null) === snapshot.revisionId;
      return {
        ...snapshot,
        chapters: chapters.filter(belongs),
        lessons: lessons.filter(belongs),
        items: items.filter(belongs),
      };
    });
    const policies = await this.completionPolicies.getForSnapshots(snapshots);
    return snapshots.map(
      (
        { course, contentVersion, revisionId, chapters, lessons, items },
        index,
      ) =>
        this.structure(
          course.id,
          contentVersion,
          revisionId ?? course.id,
          chapters,
          lessons,
          items,
          policies[index]!,
        ),
    );
  }

  async getLearningStructure(
    courseId: string,
    query: ContentVersionQuery,
  ): Promise<CourseLearningStructure> {
    const course = await this.courses.findOneBy({ id: courseId });
    if (!course) throw new NotFoundException('Course not found');
    if (query.contentVersion > course.contentVersion)
      throw new ConflictException({
        code: 'CONTENT_VERSION_UNAVAILABLE',
        message: 'Requested course content version is not available',
        details: {
          courseId,
          contentVersion: query.contentVersion,
          currentVersion: course.contentVersion,
        },
      });

    const revision = await this.revisions.findOneBy({
      courseId,
      contentVersion: query.contentVersion,
      status: 'PUBLISHED',
    });
    if (
      !revision &&
      query.contentVersion !==
        (course.initialPublishedContentVersion ??
          (course.publishedRevisionId ? undefined : course.contentVersion))
    )
      throw new ConflictException({
        code: 'CONTENT_VERSION_UNAVAILABLE',
        message: 'No published snapshot exists for the requested version',
      });
    const revisionId = revision?.id ?? IsNull();
    const [chapters, lessons, items] = await Promise.all([
      this.chapters.find({
        where: { courseId, revisionId },
        order: { order: 'ASC' },
      }),
      this.lessons.find({
        where: { courseId, revisionId },
        order: { order: 'ASC' },
      }),
      this.items.find({
        where: { courseId, revisionId },
        order: { order: 'ASC' },
      }),
    ]);
    return this.structure(
      courseId,
      query.contentVersion,
      revision?.id ?? courseId,
      chapters,
      lessons,
      items,
      await this.completionPolicies.getForInternal(
        courseId,
        query.contentVersion,
      ),
    );
  }

  private structure(
    courseId: string,
    contentVersion: number,
    revisionId: string,
    chapters: Chapter[],
    lessons: Lesson[],
    items: LearningItem[],
    completionPolicy: CourseCompletionPolicy,
  ): CourseLearningStructure {
    return {
      outline: {
        courseId,
        revisionId,
        contentVersion,
        chapters: chapters.map((chapter) => ({
          ...chapterData(chapter),
          lessons: lessons
            .filter((lesson) => lesson.chapterId === chapter.id)
            .map((lesson) => ({
              ...lessonData(lesson),
              items: items
                .filter((item) => item.lessonId === lesson.id)
                .map((item) => ({
                  ...learningItemData(item),
                  contentVersion,
                })),
            })),
        })),
      },
      completionPolicy,
    };
  }
}
