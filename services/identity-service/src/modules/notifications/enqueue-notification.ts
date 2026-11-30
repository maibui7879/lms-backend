import { randomUUID } from 'node:crypto';
import type { NotificationRequestedEvent } from '@lms/contracts';
import type { EntityManager } from 'typeorm';
import { NotificationOutboxEntity } from './notification-outbox.entity';
/** The caller must supply the mutation's transaction manager. */
export async function enqueueNotification(
  manager: EntityManager,
  payload: NotificationRequestedEvent['payload'],
): Promise<void> {
  const eventId = randomUUID();
  const event: NotificationRequestedEvent = {
    eventId,
    eventType: 'notification.requested',
    version: 1,
    occurredAt: new Date().toISOString(),
    producer: 'identity-service',
    correlationId: eventId,
    payload,
  };
  const repo = manager.getRepository(NotificationOutboxEntity);
  await repo.save(repo.create({ id: eventId, event }));
}
