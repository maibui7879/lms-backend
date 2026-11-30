import { randomUUID } from 'node:crypto';
import { ContractValidationError, parseContract } from '@lms/contracts';
import type { CourseNotificationData } from '@lms/contracts';

export interface NotificationEntry {
  id: string;
  recipientId: string;
  courseId: string | null;
  resourceId?: string | null;
  revisionId: string | null;
  type: CourseNotificationData['type'];
  title: string;
  message: string;
  eventKey: string;
  createdAt: string;
}

/** Validate broker events and create durable inbox values without accessing storage. */
export function createNotification(
  input: unknown,
  administratorId?: string,
): NotificationEntry {
  const eventType =
    input && typeof input === 'object'
      ? (input as { eventType?: unknown }).eventType
      : undefined;
  if (eventType === 'notification.requested') {
    const event = parseContract('NotificationRequestedEvent', input);
    const payload = event.payload;
    const allowed = {
      'identity-service': [
        'INSTRUCTOR_REQUESTED',
        'INSTRUCTOR_APPROVED',
        'INSTRUCTOR_REJECTED',
        'ROLE_CHANGED',
      ],
      'course-service': [
        'COURSE_SUBMITTED',
        'REVISION_SUBMITTED',
        'DISCUSSION_CREATED',
        'DISCUSSION_REPLIED',
        'COURSE_SUSPENDED',
        'COURSE_UNSUSPENDED',
        'REPORT_SUBMITTED',
        'REPORT_RESOLVED',
      ],
      'learning-service': [
        'COURSE_COMPLETED',
        'CERTIFICATE_ISSUED',
        'CERTIFICATE_REVOKED',
      ],
    };
    const adminTypes = [
      'INSTRUCTOR_REQUESTED',
      'COURSE_SUBMITTED',
      'REVISION_SUBMITTED',
      'REPORT_SUBMITTED',
    ];
    if (
      !allowed[event.producer].includes(payload.type) ||
      (payload.recipient.kind === 'ADMINS') !==
        adminTypes.includes(payload.type) ||
      !payload.message.trim() ||
      payload.message.length > 10000 ||
      (event.producer !== 'identity-service' && payload.courseId === null) ||
      (['REPORT_SUBMITTED', 'REPORT_RESOLVED'].includes(payload.type) &&
        payload.resourceId === null)
    ) {
      throw new ContractValidationError('NotificationRequestedEvent', [
        'Invalid producer, audience or content',
      ]);
    }
    const recipientId =
      payload.recipient.kind === 'USER'
        ? payload.recipient.userId
        : administratorId;
    if (!recipientId)
      throw new Error('Administrator audience must be resolved first');
    return {
      id: randomUUID(),
      recipientId,
      courseId: payload.courseId,
      revisionId: payload.revisionId,
      resourceId: payload.resourceId,
      type: payload.type,
      title: payload.title,
      message: payload.message,
      eventKey: `${event.eventId}:${recipientId.toLowerCase()}`,
      createdAt: event.occurredAt,
    };
  }
  if (eventType === 'quiz.attempt.graded') {
    const event = parseContract('AttemptGradedV2Event', input);
    const payload = event.payload;
    return {
      id: event.eventId,
      recipientId: payload.userId,
      courseId: payload.courseId,
      revisionId: null,
      resourceId: payload.attemptId,
      type: 'QUIZ_GRADED',
      title: 'Bài Quiz đã được chấm',
      message: 'Kết quả bài Quiz của bạn đã sẵn sàng.',
      eventKey: `quiz:${payload.attemptId}:graded`,
      createdAt: event.occurredAt,
    };
  }
  if (
    input &&
    typeof input === 'object' &&
    (input as { eventType?: unknown }).eventType === 'course.enrollment.created'
  ) {
    const event = parseContract('EnrollmentCreatedV2Event', input);
    const payload = event.payload;
    return {
      id: event.eventId,
      recipientId: payload.userId,
      courseId: payload.courseId,
      revisionId: null,
      type: 'ENROLLMENT_SUCCEEDED',
      title: 'Ghi danh thành công',
      message: event.courseTitle
        ? `Bạn đã ghi danh thành công khóa học “${event.courseTitle}”.`
        : 'Bạn đã ghi danh thành công khóa học.',
      eventKey: `enrollment:${payload.enrollmentId}:created`,
      createdAt: event.occurredAt,
    };
  }
  const event = parseContract('CourseReviewNotificationEvent', input);
  const payload = event.payload;
  const approved = payload.decision === 'APPROVE';
  const revision = payload.revisionId !== null;
  const type = revision
    ? approved
      ? 'REVISION_APPROVED'
      : 'REVISION_REJECTED'
    : approved
      ? 'COURSE_APPROVED'
      : 'COURSE_REJECTED';
  const title = `${revision ? 'Bản cập nhật khóa học' : 'Khóa học'} ${approved ? 'đã được duyệt' : 'bị từ chối'}`;
  const message = approved
    ? 'Nội dung đã được phê duyệt và xuất bản.'
    : `Nội dung chưa được phê duyệt.${payload.reason ? ` Lý do: ${payload.reason}` : ''}`;
  return {
    id: event.eventId,
    recipientId: payload.recipientId,
    courseId: payload.courseId,
    revisionId: payload.revisionId,
    type,
    title,
    message,
    eventKey: event.eventId,
    createdAt: event.occurredAt,
  };
}
