import { setTimeout as delay } from 'node:timers/promises';
import { HttpException } from '@nestjs/common';
import { ERROR_HTTP_STATUS } from '@lms/contracts';

/** Only idempotent reads use this bounded retry; never retry a business 4xx. */
export async function fetchServiceGet(
  url: URL,
  options: Omit<RequestInit, 'method' | 'body' | 'signal'>,
): Promise<Response> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, {
        ...options,
        method: 'GET',
        signal: AbortSignal.timeout(3000),
      });
      if (!response || typeof response.status !== 'number')
        throw new Error('Invalid upstream response');
      if (response.status < 500 || attempt === 1) return response;
    } catch (error) {
      if (attempt === 1) throw error;
    }
    await delay(100);
  }
  throw new Error('Service read failed');
}

/** Preserve recognized domain errors instead of reporting them as an outage. */
export async function propagateBusinessError(
  response: Response,
): Promise<void> {
  if (response.status < 400 || response.status >= 500) return;
  let payload: Record<string, unknown>;
  try {
    const raw = (await response.clone().json()) as Record<string, unknown>;
    payload = (
      raw.error && typeof raw.error === 'object' ? raw.error : raw
    ) as Record<string, unknown>;
  } catch {
    return;
  }
  const code = payload.code;
  if (
    typeof code === 'string' &&
    Object.hasOwn(ERROR_HTTP_STATUS, code) &&
    ERROR_HTTP_STATUS[code as keyof typeof ERROR_HTTP_STATUS] ===
      response.status
  ) {
    throw new HttpException(
      {
        code,
        message:
          typeof payload.message === 'string'
            ? payload.message
            : 'Upstream rejected the request',
        details: payload.details ?? {},
      },
      response.status,
    );
  }
}
