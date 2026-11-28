import { ServiceUnavailableException } from '@nestjs/common';
import { createPrivateKey, randomUUID, sign } from 'node:crypto';

export function createIdentityServiceToken(): string {
  return createInternalServiceToken(
    process.env.IDENTITY_INTERNAL_JWT_PRIVATE_KEY,
    'identity-service',
    'getUserAccess',
  );
}

export function createInternalServiceToken(
  privateKey: string | undefined,
  audience: string,
  scope: string,
): string {
  const pem = privateKey?.replace(/\\n/g, '\n');
  if (!pem)
    throw new ServiceUnavailableException(
      'Service JWT signing is not configured',
    );
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'rsa') throw new Error('RSA key required');
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(
      JSON.stringify({ alg: 'RS256', typ: 'JWT' }),
    ).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        iss: 'lms-internal',
        sub: 'quiz-service',
        aud: audience,
        scope,
        iat: now,
        exp: now + 240,
        jti: randomUUID(),
      }),
    ).toString('base64url');
    const input = `${header}.${payload}`;
    return `${input}.${sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
  } catch {
    throw new ServiceUnavailableException('Service JWT signing key is invalid');
  }
}
