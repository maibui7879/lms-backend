import type { Uuid } from '../http/common';

export type NotificationType =
  | 'ENROLLMENT_SUCCEEDED'
  | 'COURSE_APPROVED'
  | 'COURSE_REJECTED'
  | 'COURSE_SUSPENDED'
  | 'COURSE_UNSUSPENDED'
  | 'REPORT_SUBMITTED'
  | 'REPORT_RESOLVED'
  | 'REVISION_APPROVED'
  | 'REVISION_REJECTED'
  | 'INSTRUCTOR_REQUESTED'
  | 'INSTRUCTOR_APPROVED'
  | 'INSTRUCTOR_REJECTED'
  | 'ROLE_CHANGED'
  | 'COURSE_SUBMITTED'
  | 'REVISION_SUBMITTED'
  | 'DISCUSSION_CREATED'
  | 'DISCUSSION_REPLIED'
  | 'COURSE_COMPLETED'
  | 'CERTIFICATE_ISSUED'
  | 'CERTIFICATE_REVOKED'
  | 'QUIZ_GRADED';

export const NOTIFICATION_REQUESTED_ROUTING_KEY = 'notification.requested.v1';

/** Internal event only. Producers commit it in the same transaction as the mutation. */
export interface NotificationRequestedEvent {
  eventId: Uuid;
  eventType: 'notification.requested';
  version: 1;
  occurredAt: string;
  producer: 'identity-service' | 'course-service' | 'learning-service';
  correlationId: Uuid;
  payload: {
    recipient: { kind: 'USER'; userId: Uuid } | { kind: 'ADMINS' };
    type: NotificationType;
    courseId: Uuid | null;
    revisionId: Uuid | null;
    resourceId: Uuid | null;
    title: string;
    message: string;
  };
}

/** Only Notification may request the active administrator IDs from Identity. */
export interface NotificationAdministratorsData {
  userIds: Uuid[];
}
