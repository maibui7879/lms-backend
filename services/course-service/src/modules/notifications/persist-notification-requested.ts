import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import {
  NOTIFICATION_REQUESTED_ROUTING_KEY,
  type NotificationRequestedEvent,
} from '@lms/contracts';
import { EnrollmentOutboxEvent } from '../outbox/enrollment-outbox.entity';

/** Call with the manager of the successful mutation transaction. */
export async function persistNotificationRequested(
  manager: EntityManager,
  payload: NotificationRequestedEvent['payload'],
): Promise<void> {
  const createdAt = new Date();
  const event: NotificationRequestedEvent = {
    eventId: randomUUID(),
    eventType: 'notification.requested',
    version: 1,
    occurredAt: createdAt.toISOString(),
    producer: 'course-service',
    correlationId: randomUUID(),
    payload: {
      ...payload,
      title: payload.title.trim().slice(0, 200) || 'Course notification',
      message:
        payload.message.trim().slice(0, 10000) || 'Course activity updated.',
    },
  };
  await manager.save(EnrollmentOutboxEvent, {
    id: event.eventId,
    routingKey: NOTIFICATION_REQUESTED_ROUTING_KEY,
    event,
    createdAt,
    sentAt: null,
  });
}
