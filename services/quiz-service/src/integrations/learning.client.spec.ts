import type { CourseLearningStructure, QuizData } from '@lms/contracts';
import { LearningClient } from './learning.client';

const courseId = '33333333-3333-4333-8333-333333333333';
const chapterId = '00000000-0000-4000-8000-000000000201';
const lessonId = '00000000-0000-4000-8000-000000000211';
const requiredId = '00000000-0000-4000-8000-000000000221';
const quizId = '55555555-5555-4555-8555-555555555555';
const structure = {
  outline: {
    courseId,
    contentVersion: 1,
    chapters: [
      {
        id: chapterId,
        order: 0,
        endSectionQuiz: null,
        lessons: [
          {
            id: lessonId,
            order: 0,
            items: [
              { id: requiredId, order: 0, type: 'VIDEO' },
              {
                id: '00000000-0000-4000-8000-000000000222',
                order: 1,
                type: 'QUIZ',
                quizId,
                assessmentVersion: 1,
              },
            ],
          },
        ],
      },
    ],
  },
  completionPolicy: {
    sequence: 'SEQUENTIAL',
    requiredItemIds: [requiredId],
    chapterPolicies: [],
  },
} as unknown as CourseLearningStructure;
const quiz = {
  id: quizId,
  courseId,
  chapterId,
  lessonId,
  placement: 'LESSON',
  assessmentVersion: 1,
} as QuizData;
const access = {
  courseId,
  contentVersion: 1,
  chapters: [
    {
      chapterId,
      order: 0,
      contentVersion: 1,
      completedLessons: 0,
      totalLessons: 1,
      progressPercent: 0,
      status: 'UNLOCKED',
      reason: null,
    },
  ],
};
const item = (status: 'COMPLETED' | 'NOT_STARTED') => ({
  learningItemId: requiredId,
  contentVersion: 1,
  status,
  completedAt: status === 'COMPLETED' ? '2026-01-01T00:00:00.000Z' : null,
  invalidatedAt: null,
  invalidationReason: null,
});

describe('LearningClient prerequisites', () => {
  it.each(['NOT_STARTED', 'COMPLETED'] as const)(
    'checks a required item with status %s',
    async (status) => {
      const client = new LearningClient();
      const get = jest
        .fn()
        .mockResolvedValueOnce(access)
        .mockResolvedValueOnce({
          userId: '11111111-1111-4111-8111-111111111111',
          courseId,
          lessonId,
          contentVersion: 1,
          status,
          completedAt: null,
          items: [item(status)],
        });
      (client as unknown as { get: jest.Mock }).get = get;
      const result = client.requirePrerequisites(quiz, structure, {
        requestId: 'test',
      });
      if (status === 'NOT_STARTED')
        await expect(result).rejects.toMatchObject({
          response: { code: 'PREREQUISITE_NOT_COMPLETED' },
        });
      else await expect(result).resolves.toBeUndefined();
      expect(get).toHaveBeenCalledTimes(2);
    },
  );

  it('blocks a locked chapter before checking item progress', async () => {
    const client = new LearningClient();
    const get = jest.fn().mockResolvedValue({
      ...access,
      chapters: [
        {
          ...access.chapters[0],
          status: 'LOCKED',
          reason: 'PREVIOUS_CHAPTER_NOT_COMPLETED',
        },
      ],
    });
    (client as unknown as { get: jest.Mock }).get = get;
    await expect(
      client.requirePrerequisites(quiz, structure, { requestId: 'test' }),
    ).rejects.toMatchObject({
      response: { code: 'PREREQUISITE_NOT_COMPLETED' },
    });
    expect(get).toHaveBeenCalledTimes(1);
  });
});
