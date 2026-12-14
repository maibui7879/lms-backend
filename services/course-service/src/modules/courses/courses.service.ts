import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ILike, In, IsNull, Repository } from 'typeorm';
import type {
  AuthUser,
  ChapterData,
  LessonData,
  LearningItemData,
  CourseData,
  CourseLearnerData,
  CourseOutlineData,
  CourseQuery,
  CreateCourseRequest,
  PageData,
  PageQuery,
  InstructorCourseQuery,
  InstructorCourseWorkData,
  UpdateCourseRequest,
  VersionRequest,
} from '@lms/contracts';
import { Course } from './entities/course.entity';
import { Chapter } from '../chapters/entities/chapter.entity';
import { Lesson } from '../lessons/entities/lesson.entity';
import { LearningItem } from '../learning-items/entities/learning-item.entity';
import { Enrollment } from '../enrollments/entities/enrollment.entity';
import { CourseRevision } from '../course-revisions/entities/course-revision.entity';
import { revisionData } from '../course-revisions/course-revisions.service';
import { chapterData } from '../chapters/chapters.service';
import { lessonData } from '../lessons/lessons.service';
import { learningItemData } from '../learning-items/learning-items.service';
import { sanitizeRichText } from '../../common/rich-text';
import { courseMetadata, courseMetadataFilter } from './course-metadata';

export function courseData(saved: Course): CourseData {
  // Chỉ trả các trường được CourseData cho phép, không trả thẳng entity database.
  // Timestamps từ PostgreSQL được chuyển từ Date sang chuỗi ISO 8601 UTC.
  return {
    ...courseMetadata(saved.metadata ?? {}),
    id: saved.id,
    instructorId: saved.instructorId,
    title: saved.title,
    description: saved.description,
    thumbnailUrl: saved.thumbnailUrl,
    status: saved.status,
    moderationStatus: saved.moderationStatus ?? 'ACTIVE',
    version: saved.version,
    contentVersion: saved.contentVersion,
    createdAt: saved.createdAt.toISOString(),
    updatedAt: saved.updatedAt.toISOString(),
  };
}
@Injectable()
export class CoursesService {
  constructor(
    // NestJS/TypeORM cấp repository của bảng courses qua dependency injection.
    @InjectRepository(Course) private readonly repository: Repository<Course>,
    @InjectRepository(Chapter)
    private readonly chapters: Repository<Chapter>,
    @InjectRepository(Lesson)
    private readonly lessons: Repository<Lesson>,
    @InjectRepository(LearningItem)
    private readonly items: Repository<LearningItem>,
    @InjectRepository(Enrollment)
    private readonly enrollments: Repository<Enrollment>,
    @InjectRepository(CourseRevision)
    private readonly revisions: Repository<CourseRevision>,
  ) {}

  async listChapters(id: string, user: AuthUser): Promise<ChapterData[]> {
    const course = await this.findReadableCourse(id, user);
    const rows = await this.chapters.find({
      where: {
        courseId: id,
        revisionId: course.publishedRevisionId ?? IsNull(),
      },
      order: { order: 'ASC', id: 'ASC' },
    });
    return rows.map(chapterData);
  }

  async listLessons(id: string, user: AuthUser): Promise<LessonData[]> {
    const parent = await this.chapters.findOneBy({ id });
    if (!parent) throw new NotFoundException('Chapter not found');
    const course = await this.findReadableCourse(parent.courseId, user);
    if ((parent.revisionId ?? null) !== (course.publishedRevisionId ?? null))
      throw new NotFoundException(
        'Chapter not found in accessible course snapshot',
      );
    const rows = await this.lessons.find({
      where: {
        courseId: parent.courseId,
        chapterId: id,
        revisionId: course.publishedRevisionId ?? IsNull(),
      },
      order: { order: 'ASC', id: 'ASC' },
    });
    return rows.map(lessonData);
  }

  async listLearningItems(
    id: string,
    user: AuthUser,
  ): Promise<LearningItemData[]> {
    const parent = await this.lessons.findOneBy({ id });
    if (!parent) throw new NotFoundException('Lesson not found');
    const course = await this.findReadableCourse(parent.courseId, user);
    if ((parent.revisionId ?? null) !== (course.publishedRevisionId ?? null))
      throw new NotFoundException(
        'Lesson not found in accessible course snapshot',
      );
    const rows = await this.items.find({
      where: {
        courseId: parent.courseId,
        lessonId: id,
        revisionId: course.publishedRevisionId ?? IsNull(),
      },
      order: { order: 'ASC', id: 'ASC' },
    });
    // Rows are already scoped to the selected immutable snapshot. Legacy
    // originals can retain their last draft-edit version in storage.
    return rows.map((item) => ({
      ...learningItemData(item),
      contentVersion: course.contentVersion,
    }));
  }

  // The detail page needs titles only. Resolve the same enrollment snapshot as the player.
  async outlineSummary(id: string, user: AuthUser) {
    const course = await this.findReadableCourse(id, user);
    const where = {
      courseId: id,
      revisionId: course.publishedRevisionId ?? IsNull(),
    };
    const order = { order: 'ASC' } as const;
    const [chapters, lessons] = await Promise.all([
      this.chapters.find({ where, order, select: { id: true, title: true } }),
      this.lessons.find({
        where,
        order,
        select: { id: true, title: true, chapterId: true },
      }),
    ]);
    const byChapter = new Map<string, Pick<Lesson, 'id' | 'title'>[]>();
    for (const { id: lessonId, title, chapterId } of lessons) {
      const group = byChapter.get(chapterId) ?? [];
      group.push({ id: lessonId, title });
      byChapter.set(chapterId, group);
    }
    return {
      courseId: id,
      contentVersion: course.contentVersion,
      revisionId: course.publishedRevisionId ?? id,
      chapters: chapters.map(({ id, title }) => ({
        id,
        title,
        lessons: byChapter.get(id) ?? [],
      })),
    };
  }

  async outline(id: string, user: AuthUser): Promise<CourseOutlineData> {
    return this.readOutline(await this.findReadableCourse(id, user));
  }

  private async readOutline(
    course: Pick<Course, 'id' | 'publishedRevisionId' | 'contentVersion'>,
    revision = false,
  ): Promise<CourseOutlineData> {
    const { id } = course;
    const order = revision
      ? ({ order: 'ASC', id: 'ASC' } as const)
      : ({ order: 'ASC' } as const);
    const [chapters, lessons, items] = await Promise.all([
      this.chapters.find({
        where: {
          courseId: id,
          revisionId: course.publishedRevisionId ?? IsNull(),
        },
        order,
      }),
      this.lessons.find({
        where: {
          courseId: id,
          revisionId: course.publishedRevisionId ?? IsNull(),
        },
        order,
      }),
      this.items.find({
        where: {
          courseId: id,
          revisionId: course.publishedRevisionId ?? IsNull(),
        },
        order,
      }),
    ]);
    return {
      courseId: id,
      revisionId: course.publishedRevisionId ?? id,
      contentVersion: course.contentVersion,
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
                ...(revision ? {} : { contentVersion: course.contentVersion }),
              })),
          })),
      })),
    };
  }

  async create(dto: CreateCourseRequest, user: AuthUser): Promise<CourseData> {
    // Bước 1: dto đã qua validation tại controller; user do auth guard xác minh.
    // CourseAuthGuard xác minh danh tính; chỉ Instructor ACTIVE được tạo khóa học.
    if (user.role !== 'INSTRUCTOR' || user.status !== 'ACTIVE')
      throw new ForbiddenException('Active instructor account required');
    // Bước 2: Tạo entity trong bộ nhớ; repository.create chưa ghi vào PostgreSQL.
    // Owner lấy từ user đã xác thực, không nhận instructorId tùy ý từ request.
    // Server đặt trạng thái DRAFT và hai version ban đầu bằng 1.
    const course = this.repository.create({
      instructorId: user.id,
      title: dto.title,
      description:
        dto.descriptionFormat === 'HTML'
          ? sanitizeRichText(dto.description)
          : dto.description,
      metadata: courseMetadata(dto),
      thumbnailUrl: dto.thumbnailUrl ?? null,
      status: 'DRAFT',
      moderationStatus: 'ACTIVE',
      version: 1,
      contentVersion: 1,
    });
    let saved: Course;
    try {
      // Bước 3: INSERT vào PostgreSQL theo DATABASE_URL đã cấu hình.
      // TypeORM/database tạo UUID và timestamps; saved chứa dữ liệu sau khi lưu.
      saved = await this.repository.save(course);
    } catch {
      // Báo HTTP 503 khi lưu thất bại; không đưa SQL/credentials ra response.
      // Global exception filter sẽ bọc lỗi theo error envelope dùng chung.
      throw new ServiceUnavailableException('Course storage is unavailable');
    }
    // Bước 4: Map entity sang CourseData. Controller sẽ bọc { data, meta }
    // và trả HTTP 201; service không phụ thuộc trực tiếp vào HTTP response.
    return courseData(saved);
  }

  async list(query: CourseQuery): Promise<PageData<CourseData>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where = query.search
      ? [
          { status: 'PUBLISHED' as const, title: ILike(`%${query.search}%`) },
          {
            status: 'PUBLISHED' as const,
            description: ILike(`%${query.search}%`),
          },
        ]
      : [{ status: 'PUBLISHED' as const }];
    const filtered = where.map((item) => ({
      ...item,
      moderationStatus: 'ACTIVE' as const,
      ...courseMetadataFilter(query),
      ...(query.instructorId ? { instructorId: query.instructorId } : {}),
    }));
    const [rows, total] = await this.repository.findAndCount({
      where: filtered,
      order: {
        [query.sort ?? 'createdAt']: query.direction === 'asc' ? 'ASC' : 'DESC',
      },
      skip: (page - 1) * limit,
      take: limit,
    });
    return {
      items: rows.map(courseData),
      page,
      limit,
      total,
    };
  }

  // Direct IDs win. Cloned locations must match the quiz and version uniquely.
  async quizLocations(refs: string, user: AuthUser) {
    this.requireInstructor(user);
    const rows = typeof refs === 'string' ? refs.split(',') : [];
    if (!rows.length || rows.length > 20)
      throw new BadRequestException('Invalid quiz location batch');
    const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
    const keys = rows.map((row) => {
      const fields = row.split(':');
      const [id, course, revision, chapter, lesson, version] = fields;
      if (
        fields.length !== 6 ||
        ![id, course, chapter, revision || id, lesson || id].every((value) =>
          uuid.test(value),
        ) ||
        !/^[1-9][0-9]*$/.test(version) ||
        !Number.isSafeInteger(Number(version))
      )
        throw new BadRequestException('Invalid quiz reference');
      return {
        id,
        course,
        revision: revision || null,
        chapter,
        lesson: lesson || null,
        version,
      };
    });
    return this.repository.manager.query<
      {
        id: string;
        courseTitle: string;
        chapterTitle: string | null;
        lessonTitle: string | null;
      }[]
    >(
      `
      SELECT q.id,c.title AS "courseTitle",pos.chapter AS "chapterTitle",pos.lesson AS "lessonTitle"
      FROM jsonb_to_recordset($1::jsonb) AS q(id uuid,course uuid,revision uuid,chapter uuid,lesson uuid,version text)
      JOIN courses c ON c.id=q.course AND c."instructorId"=$2
      LEFT JOIN LATERAL (
        SELECT candidates.* FROM (
          SELECT ch.title AS chapter,l.title AS lesson,count(*) OVER () AS matches,
                 (ch.id=q.chapter AND l.id IS NOT DISTINCT FROM q.lesson) AS direct
          FROM chapters ch
          LEFT JOIN lessons l ON q.lesson IS NOT NULL AND l."chapterId"=ch.id
            AND l."courseId"=c.id AND l."revisionId" IS NOT DISTINCT FROM ch."revisionId"
          WHERE ch."courseId"=c.id AND ch."revisionId" IS NOT DISTINCT FROM COALESCE(q.revision,c."publishedRevisionId")
            AND ((ch.id=q.chapter AND l.id IS NOT DISTINCT FROM q.lesson)
              OR (q.lesson IS NULL AND ch."endSectionQuiz"->>'quizId'=q.id::text AND ch."endSectionQuiz"->>'assessmentVersion'=q.version)
              OR EXISTS (SELECT 1 FROM learning_items i WHERE i."lessonId"=l.id AND i."courseId"=c.id
                AND i."revisionId" IS NOT DISTINCT FROM ch."revisionId" AND i.type='QUIZ'
                AND i."quizId"=q.id AND i."assessmentVersion"::text=q.version))
        ) candidates WHERE direct OR matches=1
      ) pos ON true
    `,
      [JSON.stringify(keys), user.id],
    );
  }

  async listInstructorCourses(
    query: InstructorCourseQuery,
    user: AuthUser,
  ): Promise<PageData<CourseData>> {
    this.requireInstructor(user);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const base = {
      instructorId: user.id,
      ...courseMetadataFilter(query),
      ...(query.status ? { status: query.status } : {}),
    };
    const where = query.search
      ? [
          { ...base, title: ILike(`%${query.search}%`) },
          { ...base, description: ILike(`%${query.search}%`) },
        ]
      : base;
    const [rows, total] = await this.repository.findAndCount({
      where,
      order: {
        [query.sort ?? 'createdAt']: query.direction === 'asc' ? 'ASC' : 'DESC',
      },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { items: rows.map(courseData), page, limit, total };
  }

  async listInstructorCourseWork(
    query: InstructorCourseQuery,
    user: AuthUser,
  ): Promise<InstructorCourseWorkData> {
    this.requireInstructor(user);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const filter = { instructorId: user.id, ...courseMetadataFilter(query) };
    const where = query.search
      ? [
          { ...filter, title: ILike(`%${query.search}%`) },
          { ...filter, description: ILike(`%${query.search}%`) },
        ]
      : filter;
    const sort = query.sort === 'title' ? 'title' : '"activityAt"';
    const direction = query.direction === 'asc' ? 'ASC' : 'DESC';

    return this.repository.manager.transaction(
      'REPEATABLE READ',
      async (manager) => {
        const [filtered, params] = manager
          .createQueryBuilder(Course, 'course')
          .select('course.id', 'id')
          .addSelect('course.title', 'title')
          .addSelect('course.status', 'status')
          .addSelect('course.createdAt', 'createdAt')
          .addSelect('course.updatedAt', 'updatedAt')
          .addSelect('course.contentVersion', 'contentVersion')
          .where(where)
          .getQueryAndParameters();
        const statusParam = `$${params.length + 1}`;
        const offsetParam = `$${params.length + 2}`;
        const limitParam = `$${params.length + 3}`;
        type WorkRow = {
          courseId: string | null;
          revisionId: string | null;
          activeRevisionId: string | null;
          courseCount: number;
          counts: InstructorCourseWorkData['counts'];
          total: number;
        };
        const rows = await manager.query<WorkRow[]>(
          `WITH filtered_courses AS (${filtered}),
        work AS (
          SELECT id AS "courseId", NULL::uuid AS "revisionId", title, status,
                 CASE WHEN status = 'IN_REVIEW' THEN "updatedAt" ELSE "createdAt" END AS "activityAt"
            FROM filtered_courses
          UNION ALL
          SELECT course.id, revision.id, course.title, revision.status,
                 COALESCE(revision."submittedAt", revision."createdAt")
            FROM filtered_courses course
            JOIN course_revisions revision ON revision."courseId" = course.id
           WHERE course.status = 'PUBLISHED'
             AND revision.status IN ('DRAFT', 'IN_REVIEW', 'REJECTED')
        ), totals AS (
          SELECT COUNT(*) FILTER (WHERE "revisionId" IS NULL)::int AS "courseCount",
                 jsonb_build_object(
                   'DRAFT', COUNT(*) FILTER (WHERE status = 'DRAFT'),
                   'IN_REVIEW', COUNT(*) FILTER (WHERE status = 'IN_REVIEW'),
                   'PUBLISHED', COUNT(*) FILTER (WHERE status = 'PUBLISHED'),
                   'REJECTED', COUNT(*) FILTER (WHERE status = 'REJECTED')
                 ) AS counts,
                 COUNT(*) FILTER (WHERE status = ${statusParam} OR
                   (${statusParam} IS NULL AND "revisionId" IS NULL))::int AS total
            FROM work
        ), selected AS (
          SELECT * FROM work
           WHERE status = ${statusParam} OR (${statusParam} IS NULL AND "revisionId" IS NULL)
           ORDER BY ${sort} ${direction}, "courseId", "revisionId"
           OFFSET ${offsetParam} LIMIT ${limitParam}
        )
        SELECT selected."courseId", selected."revisionId", active.id AS "activeRevisionId", totals.*
          FROM totals
          LEFT JOIN selected ON true
          LEFT JOIN filtered_courses course ON course.id = selected."courseId"
          LEFT JOIN LATERAL (
            SELECT revision.id FROM course_revisions revision
             WHERE selected."revisionId" IS NULL AND selected.status = 'PUBLISHED'
               AND revision."courseId" = course.id
               AND (revision.status IN ('DRAFT', 'IN_REVIEW')
                 OR (revision.status = 'REJECTED' AND revision."baseContentVersion" = course."contentVersion"))
             ORDER BY (revision.status = 'REJECTED'), revision."createdAt" DESC, revision.id
             LIMIT 1
          ) active ON true
         ORDER BY selected.${sort} ${direction}, selected."courseId", selected."revisionId"`,
          [...params, query.status ?? null, (page - 1) * limit, limit],
        );
        const courseIds = rows.flatMap(({ courseId }) =>
          courseId ? [courseId] : [],
        );
        const revisionIds = rows.flatMap(({ revisionId, activeRevisionId }) =>
          [revisionId, activeRevisionId].filter(
            (id): id is string => id !== null,
          ),
        );
        const [courses, revisions] = await Promise.all([
          courseIds.length ? manager.findBy(Course, { id: In(courseIds) }) : [],
          revisionIds.length
            ? manager.findBy(CourseRevision, { id: In(revisionIds) })
            : [],
        ]);
        const coursesById = new Map(
          courses.map((course) => [course.id, courseData(course)]),
        );
        const revisionsById = new Map(
          revisions.map((revision) => [revision.id, revisionData(revision)]),
        );
        return {
          page,
          limit,
          total: rows[0].total,
          courseCount: rows[0].courseCount,
          counts: rows[0].counts,
          items: rows.flatMap(({ courseId, revisionId, activeRevisionId }) => {
            const course = courseId ? coursesById.get(courseId) : undefined;
            return course
              ? [
                  {
                    course,
                    revision: revisionId
                      ? (revisionsById.get(revisionId) ?? null)
                      : null,
                    activeRevision: activeRevisionId
                      ? (revisionsById.get(activeRevisionId) ?? null)
                      : null,
                  },
                ]
              : [];
          }),
        };
      },
    );
  }

  // INS requests both leading pages concurrently. Share only an in-flight
  // query for the same owner and course, never cache a completed roster.
  private readonly rosterReads = new Map<
    string,
    Promise<PageData<CourseLearnerData>>
  >();

  async listLearners(
    id: string,
    query: PageQuery,
    user: AuthUser,
  ): Promise<PageData<CourseLearnerData>> {
    this.requireInstructor(user);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    if (limit !== 100 || page > 2)
      return this.readLearnerPage(id, page, limit, user);

    const key = JSON.stringify([user.id, id]);
    let pending = this.rosterReads.get(key);
    if (!pending) {
      pending = this.readLearnerPage(id, 1, 2 * limit, user).finally(() =>
        this.rosterReads.delete(key),
      );
      this.rosterReads.set(key, pending);
    }
    const { items, total } = await pending;
    return {
      items: items.slice((page - 1) * limit, page * limit),
      total,
      page,
      limit,
    };
  }

  private async readLearnerPage(
    id: string,
    page: number,
    limit: number,
    user: AuthUser,
  ): Promise<PageData<CourseLearnerData>> {
    // Authorize, count and page in the same snapshot. The outer query preserves
    // ownership and the total even when the requested page has no learners.
    // Send course metadata once and keep page rows compact across the DB link.
    type LearnerRow = [string, string, Enrollment['status'], string, number];
    const [course] = await this.enrollments.query<
      {
        courseId: string;
        instructorId: string;
        total: number;
        learners: LearnerRow[] | null;
      }[]
    >(
      `
      WITH roster AS MATERIALIZED (
        SELECT e.id, e."userId", e.status, e."enrolledAt", e."contentVersion"
        FROM enrollments e
        JOIN courses c ON c.id = e."courseId"
        WHERE c.id = $1 AND c."instructorId" = $2 AND e.status IN ('ACTIVE', 'COMPLETED')
      )
      SELECT c.id AS "courseId", c."instructorId", (SELECT count(*)::int FROM roster) AS total,
        (SELECT json_agg(json_build_array(id, "userId", status, "enrolledAt", "contentVersion")
                         ORDER BY "enrolledAt" DESC, id ASC)
         FROM (SELECT * FROM roster ORDER BY "enrolledAt" DESC, id ASC LIMIT $3 OFFSET $4) page
        ) AS learners
      FROM courses c WHERE c.id = $1
      `,
      [id, user.id, limit, (page - 1) * limit],
    );
    if (!course) throw new NotFoundException('Course not found');
    if (course.instructorId !== user.id)
      throw new ForbiddenException('Course ownership required');
    const { total, learners } = course;
    return {
      items: (learners ?? []).map(
        ([enrollmentId, userId, status, enrolledAt, contentVersion]) => ({
          userId,
          enrollment: {
            enrollmentId,
            courseId: course.courseId,
            userId,
            status,
            enrolledAt: new Date(enrolledAt).toISOString(),
            contentVersion,
          },
        }),
      ),
      page,
      limit,
      total,
    };
  }

  async enrollmentStatistics(query: PageQuery, user: AuthUser) {
    if (user.role !== 'ADMIN' || user.status !== 'ACTIVE')
      throw new ForbiddenException('Administrator access required');
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const statuses = ['ACTIVE', 'COMPLETED'] as const;
    const [items, total, totalEnrollments] = await Promise.all([
      this.repository
        .createQueryBuilder('course')
        .leftJoin(
          Enrollment,
          'enrollment',
          'enrollment.courseId = course.id AND enrollment.status IN (:...statuses)',
          { statuses },
        )
        .select('course.id', 'id')
        .addSelect('course.title', 'title')
        .addSelect('COUNT(enrollment.id)::int', 'enrollments')
        .groupBy('course.id')
        .orderBy('course.title', 'ASC')
        .addOrderBy('course.id', 'ASC')
        .offset((page - 1) * limit)
        .limit(limit)
        .getRawMany<{ id: string; title: string; enrollments: number }>(),
      this.repository.count(),
      this.enrollments.countBy({ status: In([...statuses]) }),
    ]);
    return { items, page, limit, total, totalEnrollments };
  }

  async getInstructorCourse(id: string, user: AuthUser): Promise<CourseData> {
    return courseData(await this.ownedCourse(id, user));
  }

  async editor(id: string, user: AuthUser, revisionId?: string) {
    const course = await this.ownedCourse(id, user);
    let revision: CourseRevision | null = null;
    if (revisionId) {
      revision = await this.revisions.findOneBy({
        id: revisionId,
        courseId: id,
      });
      if (!revision) throw new NotFoundException('Course revision not found');
    } else if (course.status === 'PUBLISHED') {
      // Same priority as the instructor work list, without paging through history.
      revision = await this.revisions
        .createQueryBuilder('r')
        .where('r."courseId" = :id', { id })
        .andWhere(
          `(r.status IN ('DRAFT','IN_REVIEW') OR (r.status='REJECTED' AND r."baseContentVersion"=:version))`,
          { version: course.contentVersion },
        )
        .orderBy("(r.status='REJECTED')", 'ASC')
        .addOrderBy('r.createdAt', 'DESC')
        .addOrderBy('r.id', 'ASC')
        .getOne();
    }
    const outline = revision
      ? await this.readOutline(
          {
            id,
            publishedRevisionId: revision.id,
            contentVersion:
              revision.contentVersion ?? revision.baseContentVersion,
          },
          true,
        )
      : await this.readOutline(course);
    return {
      course: courseData(course),
      revision: revision ? revisionData(revision) : null,
      outline,
    };
  }

  private async ownedCourse(id: string, user: AuthUser) {
    this.requireInstructor(user);
    const course = await this.repository.findOneBy({ id });
    if (!course) throw new NotFoundException('Course not found');
    if (course.instructorId !== user.id)
      throw new ForbiddenException('Course ownership required');
    return course;
  }

  async get(id: string): Promise<CourseData> {
    const course = await this.repository.findOneBy({
      id,
      status: 'PUBLISHED',
      moderationStatus: 'ACTIVE',
    });
    if (!course) throw new NotFoundException('Course not found');
    return courseData(course);
  }

  private async findReadableCourse(
    id: string,
    user: AuthUser,
  ): Promise<Pick<Course, 'id' | 'contentVersion' | 'publishedRevisionId'>> {
    const course = await this.repository.findOneBy({ id });
    if (!course) throw new NotFoundException('Course not found');
    const manager = user.role === 'ADMIN' || course.instructorId === user.id;
    // Legacy self-enrollment must not select an old snapshot for authoring.
    if (course.instructorId.toLowerCase() === user.id.toLowerCase())
      return course;
    if (course.status !== 'PUBLISHED') {
      if (manager) return course;
      throw new ForbiddenException('Enrollment or course ownership required');
    }
    const enrollment = await this.enrollments.findOneBy({
      courseId: id,
      userId: user.id,
      status: In(['ACTIVE', 'COMPLETED']),
    });
    if (!enrollment) {
      if (manager) return course;
      throw new ForbiddenException('Enrollment or course ownership required');
    }
    // Select one complete published snapshot, never mix current and enrolled content.
    const contentVersion = enrollment.contentVersion;
    if (
      !Number.isSafeInteger(contentVersion) ||
      contentVersion < 1 ||
      contentVersion > course.contentVersion
    )
      throw this.unavailableSnapshot();
    const revision = await this.revisions.findOneBy({
      courseId: id,
      contentVersion,
      status: 'PUBLISHED',
    });
    const originalVersion =
      course.initialPublishedContentVersion ??
      (course.publishedRevisionId ? undefined : course.contentVersion);
    if (!revision && contentVersion !== originalVersion)
      throw this.unavailableSnapshot();
    return { id, contentVersion, publishedRevisionId: revision?.id ?? null };
  }

  private unavailableSnapshot(): ConflictException {
    return new ConflictException({
      code: 'CONTENT_VERSION_MISMATCH',
      message: 'The enrolled course content version is unavailable',
      details: {},
    });
  }

  async update(
    id: string,
    dto: UpdateCourseRequest,
    user: AuthUser,
  ): Promise<CourseData> {
    this.requireInstructor(user);
    const metadataPatch = courseMetadata(dto);
    const changes: Partial<Course> = {
      ...(dto.title !== undefined ? { title: dto.title } : {}),
      ...(dto.description !== undefined
        ? { description: dto.description }
        : {}),
      ...(dto.thumbnailUrl !== undefined
        ? { thumbnailUrl: dto.thumbnailUrl }
        : {}),
    };
    if (
      Object.keys(changes).length === 0 &&
      Object.keys(metadataPatch).length === 0
    )
      throw new ConflictException({
        code: 'VALIDATION_ERROR',
        message: 'At least one course field must be changed',
        details: {},
      });

    const current = await this.repository.findOneBy({ id });
    this.assertOwnerAndVersion(current, id, user, dto.expectedVersion);
    if (current.status === 'PUBLISHED' || current.status === 'IN_REVIEW')
      throw new ConflictException({
        code: 'INVALID_COURSE_TRANSITION',
        message:
          'Courses in review or published must be updated through the appropriate review flow',
        details: {},
      });

    const metadata = { ...current.metadata, ...metadataPatch };
    if (Object.keys(metadataPatch).length) changes.metadata = metadata;
    if (
      metadata.descriptionFormat === 'HTML' &&
      (dto.description !== undefined || dto.descriptionFormat !== undefined)
    ) {
      changes.description = sanitizeRichText(
        dto.description ?? current.description,
      );
    }

    const result = await this.repository.update(
      { id, instructorId: user.id, version: dto.expectedVersion },
      { ...changes, version: dto.expectedVersion + 1 },
    );
    if (!result.affected)
      throw this.versionConflict(dto.expectedVersion, dto.expectedVersion + 1);
    const saved = await this.repository.findOneByOrFail({ id });
    return courseData(saved);
  }

  async remove(id: string, dto: VersionRequest, user: AuthUser): Promise<void> {
    this.requireInstructor(user);
    const current = await this.repository.findOneBy({ id });
    this.assertOwnerAndVersion(current, id, user, dto.expectedVersion);
    if (current!.status === 'PUBLISHED' || current!.status === 'IN_REVIEW')
      throw new ConflictException({
        code: 'INVALID_COURSE_TRANSITION',
        message: 'Courses in review or published cannot be deleted',
        details: {},
      });
    const result = await this.repository.delete({
      id,
      instructorId: user.id,
      version: dto.expectedVersion,
    });
    if (!result.affected)
      throw this.versionConflict(dto.expectedVersion, dto.expectedVersion + 1);
  }

  private requireInstructor(user: AuthUser): void {
    if (user.role !== 'INSTRUCTOR' || user.status !== 'ACTIVE')
      throw new ForbiddenException('Active instructor account required');
  }

  private assertOwnerAndVersion(
    course: Course | null,
    id: string,
    user: AuthUser,
    expectedVersion: number,
  ): asserts course is Course {
    if (!course) throw new NotFoundException('Course not found');
    if (course.instructorId !== user.id)
      throw new ForbiddenException('Course ownership required');
    if (course.version !== expectedVersion)
      throw this.versionConflict(expectedVersion, course.version);
  }

  private versionConflict(expectedVersion: number, currentVersion: number) {
    return new ConflictException({
      code: 'VERSION_CONFLICT',
      message: 'Course was changed by another request',
      details: { expectedVersion, currentVersion },
    });
  }
}
