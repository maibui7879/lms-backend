import { ContractValidationError } from '@lms/contracts';
import type { NotificationRequestedEvent } from '@lms/contracts';
import { createNotification } from './create-notification';
import { NotificationInboxService } from '../services/notification-inbox.service';

const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const event: NotificationRequestedEvent = {
  eventId: id,
  eventType: 'notification.requested',
  version: 1,
  occurredAt: '2026-11-30T00:00:00.000Z',
  producer: 'identity-service',
  correlationId: id,
  payload: {
    recipient: { kind: 'USER', userId: id },
    type: 'ROLE_CHANGED',
    courseId: null,
    revisionId: null,
    resourceId: other,
    title: 'Role changed',
    message: 'Your role changed.',
  },
};

it('consumes the existing Quiz grading event without leaking answer keys or scores', () => {
  const grading = {
    eventId: id,
    eventType: 'quiz.attempt.graded',
    version: 2,
    occurredAt: event.occurredAt,
    producer: 'quiz-service',
    correlationId: id,
    payload: {
      attemptId: other,
      quizId: id,
      courseId: id,
      userId: id,
      assessmentVersion: 1,
      quizType: 'GRADED',
      passingScorePercent: 80,
      score: 10,
      maxScore: 10,
      passed: true,
      gradedAt: event.occurredAt,
      skillScores: [],
    },
  };
  const notification = createNotification(grading);
  expect(notification).toMatchObject({
    type: 'QUIZ_GRADED',
    resourceId: other,
    recipientId: id,
    eventKey: `quiz:${other}:graded`,
  });
  expect(notification.message).not.toContain('10');
});

it('maps non-course notifications and preserves resource links', () => {
  expect(createNotification(event)).toMatchObject({
    recipientId: id,
    courseId: null,
    resourceId: other,
    type: 'ROLE_CHANGED',
    eventKey: `${id}:${id}`,
  });
});

it.each(['COURSE_SUSPENDED', 'COURSE_UNSUSPENDED'] as const)(
  'delivers %s with the moderation reason to the course owner',
  (type) => {
    expect(
      createNotification({
        ...event,
        producer: 'course-service',
        payload: {
          ...event.payload,
          type,
          courseId: other,
          message: 'Reason: content violates the course policy.',
        },
      }),
    ).toMatchObject({
      type,
      courseId: other,
      recipientId: id,
      message: 'Reason: content violates the course policy.',
    });
  },
);

it.each([{ courseId: null }, { recipient: { kind: 'ADMINS' } }])(
  'rejects invalid course suspension notification context',
  (override) => {
    expect(() =>
      createNotification({
        ...event,
        producer: 'course-service',
        payload: {
          ...event.payload,
          type: 'COURSE_SUSPENDED',
          courseId: other,
          ...override,
        },
      }),
    ).toThrow(ContractValidationError);
  },
);

it('routes a course report to admins and the result only to its reporter', () => {
  const submitted = {
    ...event,
    producer: 'course-service',
    payload: {
      ...event.payload,
      type: 'REPORT_SUBMITTED',
      courseId: id,
      resourceId: other,
      recipient: { kind: 'ADMINS' },
      message: 'A course report is awaiting review.',
    },
  };
  expect(createNotification(submitted, other)).toMatchObject({
    recipientId: other,
    type: 'REPORT_SUBMITTED',
    courseId: id,
    resourceId: other,
  });
  expect(
    createNotification({
      ...submitted,
      payload: {
        ...submitted.payload,
        type: 'REPORT_RESOLVED',
        recipient: { kind: 'USER', userId: id },
        message: 'Your report was reviewed.',
      },
    }),
  ).toMatchObject({
    recipientId: id,
    type: 'REPORT_RESOLVED',
    resourceId: other,
  });
});

it.each([
  { type: 'REPORT_SUBMITTED', recipient: { kind: 'USER', userId: id } },
  { type: 'REPORT_RESOLVED', recipient: { kind: 'ADMINS' } },
  { resourceId: null },
  { courseId: null },
])(
  'rejects a report event with invalid audience or missing reference',
  (override) => {
    expect(() =>
      createNotification(
        {
          ...event,
          producer: 'course-service',
          payload: {
            ...event.payload,
            type: 'REPORT_SUBMITTED',
            recipient: { kind: 'ADMINS' },
            courseId: id,
            resourceId: other,
            ...override,
          },
        },
        other,
      ),
    ).toThrow(ContractValidationError);
  },
);

it('deduplicates report broadcasts when the broker redelivers them', async () => {
  const entries = new Map<string, unknown[]>();
  const inbox = new NotificationInboxService(
    {
      query: jest.fn(async (_sql: string, values: unknown[]) => {
        entries.set(values[7] as string, values);
      }),
    } as never,
    { administrators: jest.fn(async () => [id, other]) } as never,
  );
  const report = {
    ...event,
    producer: 'course-service',
    payload: {
      ...event.payload,
      type: 'REPORT_SUBMITTED',
      courseId: id,
      resourceId: other,
      recipient: { kind: 'ADMINS' },
    },
  };
  await inbox.accept(report);
  await inbox.accept(report);
  expect(entries.size).toBe(2);
});

it.each([
  { ...event, producer: 'learning-service' },
  { ...event, payload: { ...event.payload, recipient: { kind: 'ADMINS' } } },
  { ...event, payload: { ...event.payload, message: ' ' } },
])('rejects invalid producer/audience/content before storage', (input) => {
  expect(() => createNotification(input)).toThrow(ContractValidationError);
});

it('fans out to deduplicated admin inbox entries, safely replaying partial delivery', async () => {
  const persisted = new Map<string, unknown[]>();
  const database = {
    query: jest.fn(async (_sql: string, values: unknown[]) => {
      persisted.set(values[7] as string, values);
    }),
  };
  const recipients = { administrators: jest.fn(async () => [id, other]) };
  const inbox = new NotificationInboxService(
    database as never,
    recipients as never,
  );
  const submission = {
    ...event,
    payload: {
      ...event.payload,
      type: 'INSTRUCTOR_REQUESTED',
      recipient: { kind: 'ADMINS' },
    },
  };
  await inbox.accept(submission);
  await inbox.accept(submission);
  expect(persisted.size).toBe(2);
  expect([...persisted.values()].map((values) => values[1])).toEqual([
    id,
    other,
  ]);
});

it('does not discard administrator notifications when recipient lookup fails', async () => {
  const database = { query: jest.fn() };
  const inbox = new NotificationInboxService(
    database as never,
    {
      administrators: async () => {
        throw Error('offline');
      },
    } as never,
  );
  await expect(
    inbox.accept({
      ...event,
      payload: {
        ...event.payload,
        type: 'INSTRUCTOR_REQUESTED',
        recipient: { kind: 'ADMINS' },
      },
    }),
  ).rejects.toThrow('offline');
  expect(database.query).not.toHaveBeenCalled();
});

it('rejects invalid admin broadcasts before querying Identity', async () => {
  const recipients = { administrators: jest.fn() };
  const inbox = new NotificationInboxService(
    { query: jest.fn() } as never,
    recipients as never,
  );
  await expect(
    inbox.accept({
      ...event,
      payload: { ...event.payload, recipient: { kind: 'ADMINS' } },
    }),
  ).rejects.toThrow();
  expect(recipients.administrators).not.toHaveBeenCalled();
});
