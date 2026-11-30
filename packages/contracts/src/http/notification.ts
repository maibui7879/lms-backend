import type { PageQuery } from '../common/pagination';
import type { ApiResponse, Uuid } from './common';
import type { NotificationType } from '../events/notification-requested.v1';

export interface CourseNotificationData {
  id: Uuid;
  courseId: Uuid | null;
  revisionId: Uuid | null;
  type: NotificationType;
  /** Related application, discussion, attempt or certificate; absent on legacy rows. */
  resourceId?: Uuid | null;
  title: string;
  message: string;
  createdAt: string;
  readAt: string | null;
}

export interface NotificationQuery extends PageQuery {
  unreadOnly?: boolean;
}

export interface UnreadNotificationCount {
  count: number;
}

/** Payload of notification.created in the Socket.IO /notifications namespace. */
export type NotificationCreatedPayload = ApiResponse<CourseNotificationData>;
