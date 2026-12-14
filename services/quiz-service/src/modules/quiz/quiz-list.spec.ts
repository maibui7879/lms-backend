import { ForbiddenException, HttpException } from '@nestjs/common';
import type {
  AuthUser,
  InstructorQuizListItemData,
  QuizPolicy,
} from '@lms/contracts';
import type { Repository } from 'typeorm';
import type { CourseClient } from '../../integrations/course.client';
import { Quiz } from './entities/quiz.entity';
import { QuizService } from './quiz.service';

const instructorId = '11111111-1111-4111-8111-111111111111';
const courseId = '22222222-2222-4222-8222-222222222222';
const chapterId = '33333333-3333-4333-8333-333333333333';
const lessonId = '44444444-4444-4444-8444-444444444444';
const quizId = '55555555-5555-4555-8555-555555555555';
const policy: QuizPolicy = {
  quizType: 'GRADED',
  durationSeconds: 900,
  passingScorePercent: 70,
  maxAttempts: 2,
  requiredForCompletion: true,
  shuffleQuestions: false,
  shuffleChoices: false,
  reviewPolicy: 'AFTER_SUBMISSION',
};
const instructor: AuthUser = {
  id: instructorId,
  email: 'instructor@example.test',
  role: 'INSTRUCTOR',
  status: 'ACTIVE',
};
const createdAt = new Date('2026-12-05T00:00:00.000Z');
const context = {
  authorization: 'Bearer instructor-token',
  requestId: 'list-1',
};

describe('QuizService.listMine', () => {
  const query = jest.fn();
  const managedCourseIds = jest.fn();
  const quizLocations = jest.fn();
  const service = new QuizService(
    {
      manager: { query },
    } as unknown as Repository<Quiz>,
    { managedCourseIds, quizLocations } as unknown as CourseClient,
  );
  const rows = [
    { status: 'DRAFT' as const, questionCount: 0 },
    { status: 'PUBLISHED' as const, questionCount: 3 },
    { status: 'ARCHIVED' as const, questionCount: 5 },
  ].map((item) => ({
    id: quizId,
    title: `Quiz ${item.status}`,
    courseId,
    chapterId,
    lessonId,
    questionCount: item.questionCount,
    status: item.status,
    createdAt,
    policy,
  }));

  beforeEach(() => {
    managedCourseIds.mockReset().mockResolvedValue([courseId]);
    query.mockReset();
    query
      .mockResolvedValueOnce([{ total: rows.length }])
      .mockResolvedValueOnce(rows);
  });

  it('returns placement and version only for course editor requests', async () => {
    const row = { ...rows[0], placement: 'LESSON', assessmentVersion: 3 };
    query
      .mockReset()
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([row]);
    const page = await service.listMine(
      { courseId, editor: true },
      instructor,
      context,
    );
    expect(page.items[0]).toMatchObject({
      placement: 'LESSON',
      assessmentVersion: 3,
    });
    expect(quizLocations).not.toHaveBeenCalled();
  });
  it('resolves only the requested page in one batch and retains the revision', async () => {
    const row = { ...rows[0], revisionId: chapterId, assessmentVersion: 2 };
    query
      .mockReset()
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([row]);
    const location = {
      courseTitle: 'Course',
      chapterTitle: 'Chapter',
      lessonTitle: 'Lesson',
    };
    quizLocations.mockResolvedValueOnce(new Map([[quizId, location]]));
    const page = await service.listMine(
      { includeLocations: true },
      instructor,
      context,
    );
    expect(quizLocations).toHaveBeenCalledTimes(1);
    expect(quizLocations).toHaveBeenCalledWith([row], context);
    expect(page.items[0]).toMatchObject({
      id: quizId,
      location: { ...location, revisionId: chapterId },
    });
  });

  it('returns all statuses with policy and question count, scoped to the current instructor', async () => {
    const result = await service.listMine({}, instructor, context);

    expect(result).toEqual({
      items: rows.map((row): InstructorQuizListItemData => ({
        id: quizId,
        title: row.title,
        courseId,
        chapterId,
        lessonId,
        questionCount: row.questionCount,
        status: row.status,
        createdAt: createdAt.toISOString(),
        policy,
      })),
      page: 1,
      limit: 20,
      total: 3,
    });
    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('quiz.course_id = ANY($1::uuid[])'),
      [[courseId]],
    );
    expect(query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('quiz.course_id = ANY($1::uuid[])'),
      [[courseId], 20, 0],
    );
    expect(query.mock.calls[1][0]).toContain('FROM quiz_questions question');
    // Management follows the current course owner, including unattached drafts.
    expect(query.mock.calls[1][0]).not.toMatch(
      /instructor_id|revision_id|JOIN|status\s*=/i,
    );
    expect(managedCourseIds).toHaveBeenCalledWith(
      instructorId,
      context,
      undefined,
    );
    expect(query.mock.calls[1][0]).not.toMatch(
      /correct_choice_ids|prompt|choices|explanation/i,
    );
  });

  it('applies course/title filters, escapes LIKE characters and paginates', async () => {
    query.mockReset();
    query.mockResolvedValueOnce([{ total: 0 }]).mockResolvedValueOnce([]);

    const result = await service.listMine(
      { search: '  final_% ! ', courseId, page: 2, limit: 5 },
      instructor,
      context,
    );

    expect(result).toEqual({ items: [], page: 2, limit: 5, total: 0 });
    expect(managedCourseIds).toHaveBeenCalledWith(
      instructorId,
      context,
      courseId,
    );
    expect(query.mock.calls[0][0]).toContain(
      'quiz.course_id = ANY($1::uuid[])',
    );
    expect(query.mock.calls[0][0]).toContain("quiz.title ILIKE $2 ESCAPE '!'");
    expect(query.mock.calls[0][1]).toEqual([[courseId], '%final!_!% !!%']);
    expect(query.mock.calls[1][1]).toEqual([
      [courseId],
      '%final!_!% !!%',
      5,
      5,
    ]);
  });

  it('rejects users who are not active instructors without querying the database', async () => {
    await expect(
      service.listMine({}, { ...instructor, role: 'STUDENT' }, context),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(query).not.toHaveBeenCalled();
    expect(managedCourseIds).not.toHaveBeenCalled();
  });

  it('returns an empty page without querying quizzes when the instructor owns no courses', async () => {
    managedCourseIds.mockResolvedValue([]);
    await expect(service.listMine({}, instructor, context)).resolves.toEqual({
      items: [],
      page: 1,
      limit: 20,
      total: 0,
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('does not query quizzes when Course rejects access to another instructor course', async () => {
    managedCourseIds.mockRejectedValue(
      new HttpException({ code: 'NOT_COURSE_OWNER' }, 403),
    );
    await expect(
      service.listMine({ courseId }, instructor, context),
    ).rejects.toMatchObject({
      response: { code: 'NOT_COURSE_OWNER' },
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects inactive instructors before checking courses', async () => {
    await expect(
      service.listMine({}, { ...instructor, status: 'INACTIVE' }, context),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(managedCourseIds).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });
});
