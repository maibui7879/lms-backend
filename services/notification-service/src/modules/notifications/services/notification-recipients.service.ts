import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { parseContract } from '@lms/contracts';
import { createIdentityServiceToken } from '../../../auth/identity-service-token';

@Injectable()
export class NotificationRecipientsService {
  async administrators(): Promise<string[]> {
    if (!process.env.IDENTITY_URL)
      throw new ServiceUnavailableException('Identity is not configured');
    for (let attempt = 0; attempt < 2; attempt++) {
      let response: Response;
      try {
        response = await fetch(
          new URL(
            '/api/v1/internal/users/notification-administrators',
            process.env.IDENTITY_URL,
          ),
          {
            headers: {
              Authorization: `Bearer ${createIdentityServiceToken('getNotificationAdministrators')}`,
            },
            signal: AbortSignal.timeout(3000),
            redirect: 'error',
          },
        );
      } catch {
        if (attempt === 0) continue;
        throw new ServiceUnavailableException(
          'Administrator lookup unavailable',
        );
      }
      if (!response.ok) {
        if (response.status >= 500 && attempt === 0) continue;
        throw new ServiceUnavailableException('Administrator lookup rejected');
      }
      const json: unknown = await response.json();
      if (!json || typeof json !== 'object' || !('data' in json))
        throw new ServiceUnavailableException('Invalid administrator lookup');
      let userIds: string[];
      try {
        userIds = parseContract(
          'NotificationAdministratorsData',
          json.data,
        ).userIds;
      } catch {
        // A broken dependency response does not make the source event invalid.
        throw new ServiceUnavailableException('Invalid administrator lookup');
      }
      // No active administrators: retry/DLQ instead of silently discarding the request.
      if (!userIds.length)
        throw new ServiceUnavailableException(
          'No active notification administrators',
        );
      return [...new Set(userIds.map((id) => id.toLowerCase()))];
    }
    throw new ServiceUnavailableException('Administrator lookup unavailable');
  }
}
