import { randomUUID } from 'node:crypto';
import { parseContract } from '@lms/contracts';
import type { NotificationRequestedEvent } from '@lms/contracts';
import type { EntityManager } from 'typeorm';
import { NotificationOutbox } from './notification-outbox.entity';

/** Always use the business mutation's transaction manager. */
export async function enqueueNotification(
  manager: EntityManager,
  payload: NotificationRequestedEvent['payload'],
): Promise<void> {
  const eventId = randomUUID();
  const event = parseContract('NotificationRequestedEvent', {
    eventId,
    eventType: 'notification.requested',
    version: 1,
    occurredAt: new Date().toISOString(),
    producer: 'learning-service',
    correlationId: eventId,
    payload,
  });
  await manager
    .getRepository(NotificationOutbox)
    .insert({ id: eventId, event, sentAt: null });
}
