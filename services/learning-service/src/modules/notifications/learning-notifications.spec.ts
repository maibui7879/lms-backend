import { parseContract } from '@lms/contracts';
import type { CourseLearningStructure } from '@lms/contracts';
import type { EntityManager } from 'typeorm';
import { ProgressService } from '../progress/progress.service';
import { CertificatesRepository } from '../certificates/repositories/certificates.repository';
import { Certificate } from '../certificates/entities/certificate.entity';
import { CertificateDocument } from '../certificates/entities/certificate-document.entity';
import { CertificateIssuanceReceipt } from '../certificates/entities/certificate-issuance-receipt.entity';
import { NotificationOutbox } from './notification-outbox.entity';
import { AssessmentAttemptsRepository } from '../progress-sync/repositories/assessment-attempts.repository';
import { AssessmentAttempt } from '../progress-sync/entities/assessment-attempt.entity';
import { AssessmentSyncReceipt } from '../progress-sync/entities/assessment-sync-receipt.entity';
import { createLearningDataSource } from '../../database/learning-database';
import providers from '../../../test/fixtures/learning-providers.mock.json';

const enrollment = parseContract(
  'EnrollmentSnapshotData',
  providers.course.enrollment,
);
const original = parseContract(
  'CourseLearningStructure',
  providers.course.structure,
);
const event = parseContract(
  'AttemptGradedV2Event',
  providers.quiz.attemptGraded,
);

function progressHarness() {
  const contexts: Array<{
    enrollment: typeof enrollment;
    structure: CourseLearningStructure;
  }> = [];
  const notifications: unknown[] = [];
  const claims = new Set<string>();
  let pending = 0;
  const attempts: Array<{ result: typeof event.payload; gradedAt: Date }> = [];
  const items: unknown[] = [];
  const lessonRows: unknown[] = [];
  const insert = jest.fn(async (row: unknown) => {
    notifications.push(row);
  });
  const manager = {
    query: jest.fn(async (sql: string, args: unknown[]) => {
      if (sql.startsWith('INSERT INTO learning_notification_context')) {
        const snapshot = args[5] as typeof enrollment;
        if (
          !contexts.some(
            ({ enrollment: e }) =>
              e.enrollmentId === snapshot.enrollmentId &&
              e.enrolledAt === snapshot.enrolledAt &&
              e.contentVersion === snapshot.contentVersion,
          )
        )
          contexts.push({
            enrollment: structuredClone(snapshot),
            structure: structuredClone(args[6]) as CourseLearningStructure,
          });
      }
      if (
        sql.startsWith('INSERT INTO learning_completion_notification_claims')
      ) {
        const key = JSON.stringify(args);
        if (claims.has(key)) return [];
        claims.add(key);
        return [{}];
      }
      if (sql.startsWith('INSERT INTO learning_pending_completion_checks')) {
        pending++;
        return [];
      }
      if (sql.startsWith('DELETE FROM learning_pending_completion_checks')) {
        const result = Array.from({ length: pending }, () => ({}));
        pending = 0;
        return result;
      }
      if (sql.startsWith('SELECT enrollment, structure'))
        return contexts
          .filter(
            ({ enrollment: e }) =>
              e.userId === args[0] &&
              e.courseId === args[1] &&
              Date.parse(e.enrolledAt) <= Date.parse(args[2] as string),
          )
          .toSorted(
            (a, b) =>
              Date.parse(b.enrollment.enrolledAt) -
                Date.parse(a.enrollment.enrolledAt) ||
              b.enrollment.contentVersion - a.enrollment.contentVersion,
          )
          .slice(0, 1);
      return [];
    }),
    getRepository: jest.fn(() => ({ insert })),
  } as unknown as EntityManager;
  const course = {
    structure: jest.fn(async () => original),
    structures: jest.fn(async (enrollments: (typeof enrollment)[]) =>
      enrollments.map(() => original),
    ),
    enrollments: async function* () {
      yield enrollment;
    },
  };
  const completions = { list: jest.fn(async () => items) };
  const assessments = {
    list: jest.fn(async (e: typeof enrollment) =>
      attempts.filter(({ gradedAt }) => gradedAt >= new Date(e.enrolledAt)),
    ),
  };
  const lessons = { list: jest.fn(async () => lessonRows) };
  const migrations = { list: jest.fn(async () => []) };
  const service = new ProgressService(
    course as never,
    completions as never,
    assessments as never,
    lessons as never,
    {} as never,
    migrations as never,
    {} as never,
  );
  const quizOnly = structuredClone(original);
  quizOnly.outline.chapters = [];
  quizOnly.completionPolicy.requiredItemIds = [];
  quizOnly.completionPolicy.chapterPolicies = [];
  quizOnly.completionPolicy.requiredAssessments = [
    {
      quizId: event.payload.quizId,
      assessmentVersion: event.payload.assessmentVersion,
      passingScorePercent: event.payload.passingScorePercent,
    },
  ];
  return {
    service,
    manager,
    notifications,
    attempts,
    contexts,
    quizOnly,
    insert,
    course,
    items,
    lessonRows,
  };
}

describe('Learning notification transitions', () => {
  it('commits the actual quiz projection when context is missing and skips the observer on result replay', async () => {
    const h = progressHarness();
    const receipt = {
      eventId: event.eventId,
      attemptId: event.payload.attemptId,
      assessmentVersion: event.payload.assessmentVersion,
      userId: event.payload.userId,
      courseId: event.payload.courseId,
    };
    let saved: Record<string, unknown> | undefined;
    const getRepository = h.manager.getRepository as jest.Mock;
    const originalRepository = getRepository.getMockImplementation()!;
    getRepository.mockImplementation((entity) => {
      if (![AssessmentAttempt, AssessmentSyncReceipt].includes(entity))
        return originalRepository(entity);
      let values: Record<string, unknown>;
      const builder = {
        insert: () => builder,
        into: () => builder,
        orIgnore: () => builder,
        values: (row: Record<string, unknown>) => {
          values = row;
          return builder;
        },
        execute: async () => {
          if (entity === AssessmentAttempt && !saved) {
            saved = values;
            h.attempts.push({
              result: values.result as typeof event.payload,
              gradedAt: values.gradedAt as Date,
            });
          }
        },
      };
      return {
        createQueryBuilder: () => builder,
        findOneOrFail: async () => receipt,
        findOneBy: async () => saved ?? null,
      };
    });
    const database = {
      run: async (fn: (db: unknown) => unknown) =>
        fn({
          transaction: async (fn: (m: unknown) => unknown) => fn(h.manager),
        }),
    };
    const observer = jest.spyOn(h.service, 'observeAssessment');
    const repo = new AssessmentAttemptsRepository(
      database as never,
      { get: () => h.service } as never,
    );
    await expect(repo.record(event)).resolves.toBe('SYNCED');
    expect(saved?.result).toEqual({
      ...event.payload,
      gradedAt: new Date(event.payload.gradedAt).toISOString(),
    });
    expect(h.manager.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO learning_pending_completion_checks'),
      expect.arrayContaining([event.eventId]),
    );
    expect(h.manager.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO learning_assessment_sync_receipts'),
      expect.arrayContaining(['SYNCED']),
    );
    await expect(repo.record(event)).resolves.toBe('SYNCED');
    expect(observer).toHaveBeenCalledTimes(1);
    expect(h.attempts).toHaveLength(1);
    await h.service.initializeNotificationContext(
      h.manager,
      enrollment,
      h.quizOnly,
    );
    expect(h.notifications).toHaveLength(1);
  });

  it('emits on the final lesson transition and suppresses repeated item and lesson completion', async () => {
    const h = progressHarness();
    const structure = structuredClone(original);
    structure.outline.chapters = [structure.outline.chapters[0]];
    const lesson = structure.outline.chapters[0].lessons[0];
    lesson.items = [lesson.items[0]];
    structure.completionPolicy.requiredItemIds = [lesson.items[0].id];
    structure.completionPolicy.requiredAssessments = [];
    structure.completionPolicy.chapterPolicies = [];
    const afterItem = await h.service.observeCompletion(
      h.manager,
      enrollment,
      structure,
    );
    h.items.push({
      learningItemId: lesson.items[0].id,
      completedAt: new Date(event.payload.gradedAt),
      status: 'COMPLETED',
      migrationCount: 0,
    });
    await afterItem();
    expect(h.notifications).toHaveLength(0);
    const afterLesson = await h.service.observeCompletion(
      h.manager,
      enrollment,
      structure,
    );
    h.lessonRows.push({
      lessonId: lesson.id,
      completedAt: new Date(event.payload.gradedAt),
      migrationCount: 0,
    });
    await afterLesson();
    const repeated = await h.service.observeCompletion(
      h.manager,
      enrollment,
      structure,
    );
    await repeated();
    expect(h.notifications).toHaveLength(1);
  });

  it('completes a quiz-only course using enrollment-event context, without a previous mutation or GET', async () => {
    const h = progressHarness();
    await h.service.pinNotificationContext(h.manager, enrollment, h.quizOnly);
    expect(h.notifications).toHaveLength(0);
    const after = await h.service.observeAssessment(
      h.manager,
      enrollment.userId,
      enrollment.courseId,
      event.payload.gradedAt,
      event.eventId,
      event.payload,
    );
    h.attempts.push({
      result: event.payload,
      gradedAt: new Date(event.payload.gradedAt),
    });
    await after();
    expect(h.notifications).toHaveLength(1);
    const row = h.notifications[0] as { event: unknown };
    expect(
      parseContract('NotificationRequestedEvent', row.event).payload,
    ).toMatchObject({
      type: 'COURSE_COMPLETED',
      courseId: enrollment.courseId,
      recipient: { kind: 'USER', userId: enrollment.userId },
    });
    const replay = await h.service.observeAssessment(
      h.manager,
      enrollment.userId,
      enrollment.courseId,
      event.payload.gradedAt,
      event.eventId,
      event.payload,
    );
    await replay();
    expect(h.notifications).toHaveLength(1);
    expect(h.insert).toHaveBeenCalledTimes(1);
  });

  it('keeps legacy grading successful, then emits once when missing context arrives after the result', async () => {
    const h = progressHarness();
    const after = await h.service.observeAssessment(
      h.manager,
      enrollment.userId,
      enrollment.courseId,
      event.payload.gradedAt,
      event.eventId,
      event.payload,
    );
    h.attempts.push({
      result: event.payload,
      gradedAt: new Date(event.payload.gradedAt),
    });
    await expect(after()).resolves.toBeUndefined();
    expect(h.notifications).toHaveLength(0);
    await h.service.initializeNotificationContext(
      h.manager,
      enrollment,
      h.quizOnly,
    );
    await h.service.initializeNotificationContext(
      h.manager,
      enrollment,
      h.quizOnly,
    );
    expect(h.notifications).toHaveLength(1);
  });

  it('uses the pinned session at grading time, not a later retake or its assessment version', async () => {
    const h = progressHarness();
    await h.service.pinNotificationContext(h.manager, enrollment, h.quizOnly);
    const later = {
      ...enrollment,
      contentVersion: enrollment.contentVersion + 1,
      enrolledAt: '2099-01-01T00:00:00Z',
    };
    const next = structuredClone(h.quizOnly);
    next.outline.contentVersion = later.contentVersion;
    next.completionPolicy.contentVersion = later.contentVersion;
    next.completionPolicy.requiredAssessments[0].assessmentVersion++;
    await h.service.pinNotificationContext(h.manager, later, next);
    const after = await h.service.observeAssessment(
      h.manager,
      enrollment.userId,
      enrollment.courseId,
      event.payload.gradedAt,
      event.eventId,
      event.payload,
    );
    h.attempts.push({
      result: event.payload,
      gradedAt: new Date(event.payload.gradedAt),
    });
    await after();
    expect(h.notifications).toHaveLength(1);
    expect(
      h.contexts[0].structure.completionPolicy.requiredAssessments[0]
        .assessmentVersion,
    ).toBe(event.payload.assessmentVersion);
  });

  it('does not emit for failed assessments, unrelated versions, enrollment replays, or course-progress GET', async () => {
    const h = progressHarness();
    await h.service.pinNotificationContext(h.manager, enrollment, h.quizOnly);
    await h.service.pinNotificationContext(h.manager, enrollment, original);
    expect(h.contexts[0].structure).toEqual(h.quizOnly);
    for (const result of [
      { ...event.payload, passed: false, score: 0 },
      { ...event.payload, assessmentVersion: 999 },
    ]) {
      const after = await h.service.observeAssessment(
        h.manager,
        enrollment.userId,
        enrollment.courseId,
        result.gradedAt,
        event.eventId,
        result,
      );
      h.attempts.push({ result, gradedAt: new Date(result.gradedAt) });
      await after();
    }
    await h.service.getCourseProgress(enrollment.courseId, {
      userId: enrollment.userId,
      authorization: '',
      requestId: event.eventId,
    });
    expect(h.notifications).toHaveLength(0);
  });

  it('does not complete an older pinned version when a newer session was active at grading time', async () => {
    const h = progressHarness();
    await h.service.pinNotificationContext(h.manager, enrollment, h.quizOnly);
    const newer = {
      ...enrollment,
      contentVersion: enrollment.contentVersion + 1,
      enrolledAt: new Date(
        Date.parse(event.payload.gradedAt) - 1000,
      ).toISOString(),
    };
    const structure = structuredClone(h.quizOnly);
    structure.outline.contentVersion = newer.contentVersion;
    structure.completionPolicy.contentVersion = newer.contentVersion;
    structure.completionPolicy.requiredAssessments[0].assessmentVersion++;
    await h.service.pinNotificationContext(h.manager, newer, structure);
    const after = await h.service.observeAssessment(
      h.manager,
      enrollment.userId,
      enrollment.courseId,
      event.payload.gradedAt,
      event.eventId,
      event.payload,
    );
    h.attempts.push({
      result: event.payload,
      gradedAt: new Date(event.payload.gradedAt),
    });
    await after();
    expect(h.notifications).toHaveLength(0);
    expect(h.manager.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO learning_pending_completion_checks'),
      expect.arrayContaining([event.eventId]),
    );
  });

  it('rejects a mismatched pinned content version', async () => {
    const h = progressHarness();
    await expect(
      h.service.pinNotificationContext(
        h.manager,
        { ...enrollment, contentVersion: 999 },
        h.quizOnly,
      ),
    ).rejects.toThrow();
    expect(h.contexts).toHaveLength(0);
  });
});

function certificateHarness() {
  let rows = new Map<unknown, Array<Record<string, unknown>>>();
  let failOutbox = false;
  const matches = (
    row: Record<string, unknown>,
    where: Record<string, unknown>,
  ) =>
    Object.entries(where).every(
      ([k, v]) => typeof v === 'object' || row[k] === v,
    );
  const manager = {
    query: jest.fn(async () => []),
    getRepository: (entity: unknown) => {
      if (!rows.has(entity)) rows.set(entity, []);
      const table = rows.get(entity)!;
      const find = (where: Record<string, unknown>) =>
        table.find((row) => matches(row, where)) ?? null;
      return {
        findOneBy: jest.fn(async (where) => find(where)),
        findOneByOrFail: jest.fn(async (where) => find(where)),
        findOne: jest.fn(async ({ where }) => find(where)),
        insert: jest.fn(async (row) => {
          if (entity === NotificationOutbox && failOutbox)
            throw new Error('outbox insert failed');
          table.push({ ...row });
        }),
        update: jest.fn(async (id, values) => {
          const row = typeof id === 'string' ? find({ id }) : find(id);
          if (row) Object.assign(row, values);
        }),
        delete: jest.fn(async () => undefined),
      };
    },
  };
  const database = {
    run: async (fn: (db: unknown) => Promise<unknown>) =>
      fn({
        transaction: async (fn: (m: unknown) => Promise<unknown>) => {
          const snapshot = new Map(
            [...rows].map(([k, v]) => [k, structuredClone(v)]),
          );
          try {
            return await fn(manager);
          } catch (error) {
            rows = snapshot;
            throw error;
          }
        },
      }),
  };
  const repo = new CertificatesRepository(database as never);
  const key = {
    userId: enrollment.userId,
    courseId: enrollment.courseId,
    key: 'issue-once',
  };
  const snapshot = {
    enrollmentId: enrollment.enrollmentId,
    enrolledAt: enrollment.enrolledAt,
    contentVersion: enrollment.contentVersion,
    courseTitle: 'Course',
  };
  const issue = (receipt = key) =>
    repo.issue(
      receipt,
      snapshot,
      async () => true,
      async (certificate) => ({
        certificateId: certificate.id,
        recipientName: 'Learner',
        pdf: Buffer.from('pdf'),
      }),
    );
  return {
    repo,
    issue,
    key,
    rows: (entity: unknown) => rows.get(entity) ?? [],
    fail: () => {
      failOutbox = true;
    },
  };
}

describe('certificate transactional notifications', () => {
  it('emits once for first issue and first revoke, never idempotent receipts or existing-version requests', async () => {
    const h = certificateHarness();
    const certificate = await h.issue();
    await h.issue();
    await h.issue({ ...h.key, key: 'different-receipt' });
    await h.repo.revoke(certificate.id, enrollment.userId, 'Reason');
    await h.repo.revoke(certificate.id, enrollment.userId, 'Different reason');
    expect(
      h
        .rows(NotificationOutbox)
        .map(
          ({ event }) =>
            parseContract('NotificationRequestedEvent', event).payload.type,
        ),
    ).toEqual(['CERTIFICATE_ISSUED', 'CERTIFICATE_REVOKED']);
    expect(h.rows(Certificate)).toHaveLength(1);
    expect(h.rows(CertificateDocument)).toHaveLength(1);
  });

  it('rolls back issuance, document and receipt when durable enqueue fails', async () => {
    const h = certificateHarness();
    h.fail();
    await expect(h.issue()).rejects.toThrow('outbox insert failed');
    for (const entity of [
      Certificate,
      CertificateDocument,
      CertificateIssuanceReceipt,
      NotificationOutbox,
    ])
      expect(h.rows(entity)).toHaveLength(0);
  });

  it('rolls back revocation when enqueue fails', async () => {
    const h = certificateHarness();
    const certificate = await h.issue();
    h.fail();
    await expect(
      h.repo.revoke(certificate.id, enrollment.userId, 'Reason'),
    ).rejects.toThrow('outbox insert failed');
    expect(h.rows(Certificate)[0].status).toBe('ACTIVE');
    expect(h.rows(NotificationOutbox)).toHaveLength(1);
  });

  it('registers the outbox and migration without enabling schema synchronization', () => {
    const source = createLearningDataSource('postgres://unused/test');
    expect(source.options.synchronize).toBe(false);
    expect(source.options.entities).toContain(NotificationOutbox);
    expect(
      (source.options.migrations as Function[]).map((m) => m.name),
    ).toContain('LearningNotifications1796002000000');
  });
});
