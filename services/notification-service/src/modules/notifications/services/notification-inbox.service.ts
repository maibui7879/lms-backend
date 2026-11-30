import { Injectable, Optional } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { parseContract } from '@lms/contracts';
import { createNotification } from '../mappers/create-notification';
import type { NotificationEntry } from '../mappers/create-notification';
import { NotificationRecipientsService } from './notification-recipients.service';

/** A single INSERT deduplicates broker redelivery before ACK. No Course DB access. */
@Injectable()
export class NotificationInboxService {
  constructor(
    private readonly database: DataSource,
    @Optional() private readonly recipients?: NotificationRecipientsService,
  ) {}

  async accept(input: unknown): Promise<void> {
    if (
      input &&
      typeof input === 'object' &&
      (input as { eventType?: unknown }).eventType === 'notification.requested'
    ) {
      const event = parseContract('NotificationRequestedEvent', input);
      if (event.payload.recipient.kind === 'ADMINS') {
        // Validate producer/audience/content BEFORE making any external call.
        createNotification(event, event.eventId);
        if (!this.recipients)
          throw new Error('Recipient resolver is unavailable');
        for (const id of await this.recipients.administrators())
          await this.insert(createNotification(event, id));
        return;
      }
    }
    await this.insert(createNotification(input));
  }

  private async insert(notification: NotificationEntry): Promise<void> {
    await this.database.query(
      `INSERT INTO notification.notifications
      (id, "recipientId", "courseId", "revisionId", type, title, message, "eventKey", "createdAt", "resourceId", "readAt", "emittedAt")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULL,NULL)
      ON CONFLICT ("eventKey") DO NOTHING`,
      [
        notification.id,
        notification.recipientId,
        notification.courseId,
        notification.revisionId,
        notification.type,
        notification.title,
        notification.message,
        notification.eventKey,
        notification.createdAt,
        notification.resourceId ?? null,
      ],
    );
  }
}
