import type { AuthUser, LearnerAssessmentSummary } from '@lms/contracts';
import { QuizStatisticService } from './quiz-statistic.service';
import { StatisticPageQueryPipe } from './statistic-page-query.pipe';

const courseId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const quizId = '33333333-3333-4333-8333-333333333333';
const owner: AuthUser = {
  id: '44444444-4444-4444-8444-444444444444',
  email: 'owner@example.com',
  role: 'INSTRUCTOR',
  status: 'ACTIVE',
};
const context = { authorization: 'Bearer token', requestId: 'request-1' };
const summary: LearnerAssessmentSummary = {
  userId,
  courseId,
  quizId,
  assessmentVersion: 2,
  gradedAttempts: 3,
  bestScorePercent: 80,
  passed: true,
};

function fixture(result = { items: [summary], total: 1 }) {
  const query = jest.fn(async (_sql: string, _params: unknown[]) => [result]);
  const requirePreviewAccess = jest.fn(async () => undefined);
  const service = new QuizStatisticService(
    { query } as never,
    { requirePreviewAccess } as never,
  );
  return { service, query, requirePreviewAccess };
}

describe('course learner assessment summaries', () => {
  it('returns the same page to an authorized internal caller without a user token', async () => {
    const f = fixture();
    await expect(
      f.service.listLearnerAssessmentsInternal(courseId, {
        page: 1,
        limit: 10,
      }),
    ).resolves.toEqual({ items: [summary], page: 1, limit: 10, total: 1 });
    expect(f.requirePreviewAccess).not.toHaveBeenCalled();
    expect(f.query.mock.calls[0][1]).toEqual([courseId, 1, 10]);
  });

  it('checks course ownership and returns paged graded-quiz summaries', async () => {
    const f = fixture();
    expect(
      await f.service.listLearnerAssessments(
        courseId,
        { page: 2, limit: 5 },
        owner,
        context,
      ),
    ).toEqual({
      items: [summary],
      page: 2,
      limit: 5,
      total: 1,
    });
    expect(f.requirePreviewAccess).toHaveBeenCalledWith(
      courseId,
      context,
      false,
    );
    expect(f.query.mock.calls[0][1]).toEqual([courseId, 2, 5]);
    const sql = f.query.mock.calls[0][0] as string;
    expect(sql).toContain("policy_snapshot->>'quizType' = 'GRADED'");
    expect(sql).toContain("grading_status = 'GRADED'");
    expect(sql).toContain(
      'GROUP BY user_id, course_id, quiz_id, assessment_version',
    );
  });

  it('keeps a pending learner summary without inventing a score', async () => {
    const pending = {
      ...summary,
      gradedAttempts: 0,
      bestScorePercent: null,
      passed: false,
    };
    const f = fixture({ items: [pending], total: 1 });
    expect(
      (await f.service.listLearnerAssessments(courseId, {}, owner, context))
        .items[0],
    ).toEqual(pending);
    expect(f.query.mock.calls[0][1]).toEqual([courseId, 1, 20]);
  });

  it('allows admin but rejects students and inactive owners before querying data', async () => {
    const f = fixture();
    await f.service.listLearnerAssessments(
      courseId,
      {},
      { ...owner, role: 'ADMIN' },
      context,
    );
    expect(f.requirePreviewAccess).toHaveBeenLastCalledWith(
      courseId,
      context,
      true,
    );
    f.query.mockClear();
    await expect(
      f.service.listLearnerAssessments(
        courseId,
        {},
        { ...owner, role: 'STUDENT' },
        context,
      ),
    ).rejects.toMatchObject({ response: { code: 'FORBIDDEN' } });
    await expect(
      f.service.listLearnerAssessments(
        courseId,
        {},
        { ...owner, status: 'INACTIVE' },
        context,
      ),
    ).rejects.toMatchObject({ response: { code: 'FORBIDDEN' } });
    expect(f.query).not.toHaveBeenCalled();
  });

  it('does not expose data when Course rejects ownership', async () => {
    const f = fixture();
    f.requirePreviewAccess.mockRejectedValueOnce(new Error('Not course owner'));
    await expect(
      f.service.listLearnerAssessments(courseId, {}, owner, context),
    ).rejects.toThrow('Not course owner');
    expect(f.query).not.toHaveBeenCalled();
  });
});

describe('quiz statistics', () => {
  function statsFixture() {
    const query = jest
      .fn()
      .mockResolvedValueOnce([
        { courseId, instructorId: owner.id, assessmentVersion: 2 },
      ])
      .mockResolvedValueOnce([
        {
          gradedAttempts: 4,
          averageScorePercent: 75,
          passRatePercent: 50,
        },
      ])
      .mockResolvedValueOnce([
        {
          questionId: quizId,
          responses: 3,
          correctResponses: 2,
          difficultyPercent: 100 / 3,
        },
      ]);
    const requirePreviewAccess = jest.fn(async () => undefined);
    const service = new QuizStatisticService(
      { query } as never,
      { requirePreviewAccess } as never,
    );
    return { service, query, requirePreviewAccess };
  }

  it('returns graded results for one quiz and its current assessment version', async () => {
    const f = statsFixture();
    await expect(
      f.service.getQuizStatistics(quizId, owner, context),
    ).resolves.toEqual({
      quizId,
      assessmentVersion: 2,
      gradedAttempts: 4,
      averageScorePercent: 75,
      passRatePercent: 50,
      questions: [
        {
          questionId: quizId,
          responses: 3,
          correctResponses: 2,
          difficultyPercent: 100 / 3,
        },
      ],
    });
    expect(f.requirePreviewAccess).toHaveBeenCalledWith(
      courseId,
      context,
      false,
    );
    expect(f.query.mock.calls[1][1]).toEqual([quizId, 2]);
    expect(f.query.mock.calls[2][1]).toEqual([quizId, 2]);
    expect(f.query.mock.calls[1][0]).toContain(
      "policy_snapshot->>'quizType' = 'GRADED'",
    );
    expect(f.query.mock.calls[2][0]).toContain(
      'answer.attempt_id = attempt.id AND answer.question_id = q.id',
    );
  });

  it('rejects non owners before reading attempt results', async () => {
    const f = statsFixture();
    await expect(
      f.service.getQuizStatistics(quizId, { ...owner, id: userId }, context),
    ).rejects.toMatchObject({ response: { code: 'NOT_COURSE_OWNER' } });
    expect(f.query).toHaveBeenCalledTimes(1);
    expect(f.requirePreviewAccess).not.toHaveBeenCalled();
  });

  it('allows admin after Course confirms access', async () => {
    const f = statsFixture();
    await f.service.getQuizStatistics(
      quizId,
      { ...owner, role: 'ADMIN' },
      context,
    );
    expect(f.requirePreviewAccess).toHaveBeenCalledWith(
      courseId,
      context,
      true,
    );
  });

  it('returns null percentages when no graded attempt exists', async () => {
    const f = statsFixture();
    f.query
      .mockReset()
      .mockResolvedValueOnce([
        { courseId, instructorId: owner.id, assessmentVersion: 2 },
      ])
      .mockResolvedValueOnce([
        {
          gradedAttempts: 0,
          averageScorePercent: null,
          passRatePercent: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          questionId: quizId,
          responses: 0,
          correctResponses: 0,
          difficultyPercent: null,
        },
      ]);
    await expect(
      f.service.getQuizStatistics(quizId, owner, context),
    ).resolves.toMatchObject({
      gradedAttempts: 0,
      averageScorePercent: null,
      passRatePercent: null,
      questions: [{ responses: 0, difficultyPercent: null }],
    });
  });
});

describe('StatisticPageQueryPipe', () => {
  const pipe = new StatisticPageQueryPipe();
  it('parses URL pagination', () => {
    expect(pipe.transform({ page: '2', limit: '10' })).toEqual({
      page: 2,
      limit: 10,
    });
  });
  it.each([{ page: '0' }, { limit: '101' }, { page: '1.5' }, { userId }])(
    'rejects invalid or unrelated query fields %j',
    (query) => expect(() => pipe.transform(query)).toThrow(),
  );
});
