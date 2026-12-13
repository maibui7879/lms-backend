import {
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { MockAuthGuard } from '@lms/auth';
import type { AuthenticatedRequest } from '@lms/auth';
import { parseContract } from '@lms/contracts';
import type { AuthUser, UserAccessStatus } from '@lms/contracts';
import { createPublicKey, verify } from 'node:crypto';
import { createIdentityServiceToken } from './identity-service-token';

/** Mock identities are accepted only when explicitly enabled for local/test. */
@Injectable()
export class CourseAuthGuard implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (process.env.MOCK_AUTH === 'true')
      return new MockAuthGuard().canActivate(context);
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    delete request.user;
    const authorization = request.headers.authorization;
    request.user = await this.authenticate(
      typeof authorization === 'string' ? authorization : '',
    );
    return true;
  }

  /** Always verifies Identity, regardless of the HTTP-only MOCK_AUTH setting. */
  async authenticate(authorization: string): Promise<AuthUser> {
    const token = authorization;
    if (
      typeof token !== 'string' ||
      !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)
    )
      throw new UnauthorizedException('Bearer token required');
    const publicKey = process.env.JWT_PUBLIC_KEY?.replace(/\\n/g, '\n');
    const identityUrl = process.env.IDENTITY_URL;
    if (!publicKey || !identityUrl)
      throw new ServiceUnavailableException(
        'Identity authentication is not configured',
      );
    const [header, payload, signature] = token.slice(7).split('.');
    let claims;
    try {
      const metadata = JSON.parse(
        Buffer.from(header, 'base64url').toString(),
      ) as { alg?: string };
      const key = createPublicKey(publicKey);
      if (
        metadata.alg !== 'RS256' ||
        key.asymmetricKeyType !== 'rsa' ||
        !verify(
          'RSA-SHA256',
          Buffer.from(`${header}.${payload}`),
          key,
          Buffer.from(signature, 'base64url'),
        )
      )
        throw new Error('Invalid signature');
      claims = parseContract(
        'JwtClaims',
        JSON.parse(Buffer.from(payload, 'base64url').toString()),
      );
      const now = Math.floor(Date.now() / 1000);
      if (
        claims.iss !== 'identity-service' ||
        claims.exp <= now ||
        claims.iat > now ||
        claims.exp <= claims.iat
      )
        throw new Error('Invalid token claims');
    } catch {
      throw new UnauthorizedException('Invalid or expired access token');
    }
    const access = await this.currentAccess(identityUrl, claims.sub);
    if (access.status !== 'ACTIVE')
      throw new ForbiddenException('Account is inactive');
    if (access.role !== claims.role)
      throw new UnauthorizedException(
        'Token permissions have changed; refresh the session',
      );
    return {
      id: claims.sub,
      email: claims.email,
      role: access.role,
      status: access.status,
    };
  }

  // Every request verifies its own JWT above. Only the concurrent lookup of
  // the same Identity account is shared, never a completed authorization.
  private readonly pendingAccess = new Map<string, Promise<UserAccessStatus>>();

  private currentAccess(identityUrl: string, userId: string) {
    const key = JSON.stringify([identityUrl, userId]);
    const pending = this.pendingAccess.get(key);
    if (pending) return pending;
    const request = this.fetchAccess(identityUrl, userId).finally(() =>
      this.pendingAccess.delete(key),
    );
    this.pendingAccess.set(key, request);
    return request;
  }

  private async fetchAccess(identityUrl: string, userId: string) {
    const credential = createIdentityServiceToken();
    try {
      const response = await fetch(
        new URL(`/api/v1/internal/users/${userId}/access`, identityUrl),
        {
          headers: { Authorization: `Bearer ${credential}` },
          signal: AbortSignal.timeout(3000),
          redirect: 'error',
        },
      );
      if (!response.ok) throw new Error('Identity unavailable');
      const body = (await response.json()) as { data?: unknown };
      const access = parseContract('UserAccessStatus', body.data);
      if (access.userId !== userId) throw new Error('Unexpected identity');
      return access;
    } catch {
      throw new ServiceUnavailableException(
        'Identity access check unavailable',
      );
    }
  }
}
