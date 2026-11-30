import { generateKeyPairSync, verify } from 'node:crypto';
import { QuizClient } from './quiz.client';
import { createServiceToken } from '../common/auth/service-token';

describe('Quiz internal service authentication', () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKey = keys.privateKey
    .export({ type: 'pkcs8', format: 'pem' })
    .toString();

  beforeEach(() => {
    process.env.QUIZ_INTERNAL_JWT_PRIVATE_KEY = privateKey;
    process.env.QUIZ_SERVICE_TOKEN = 'expired-legacy-token';
  });
  afterEach(() => {
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
  });

  it.each(['getAttemptAccess', 'getQuizRecommendationContext'] as const)(
    'signs a fresh narrowly scoped %s token',
    (scope) => {
      const first = createServiceToken('quiz', scope);
      const second = createServiceToken('quiz', scope);
      expect(first).not.toBe(second);
      const [header, payload, signature] = first.split('.');
      expect(
        verify(
          'RSA-SHA256',
          Buffer.from(`${header}.${payload}`),
          keys.publicKey,
          Buffer.from(signature, 'base64url'),
        ),
      ).toBe(true);
      const claims = JSON.parse(
        Buffer.from(payload, 'base64url').toString(),
      ) as Record<string, unknown>;
      expect(claims).toMatchObject({
        iss: 'lms-internal',
        sub: 'learning-service',
        aud: 'quiz-service',
        scope,
      });
      expect(Number(claims.exp) - Number(claims.iat)).toBe(240);
    },
  );

  it('prefers a new JWT over legacy credentials for every Quiz call', async () => {
    const tokens: string[] = [];
    global.fetch = jest.fn(async (_url: unknown, options?: RequestInit) => {
      tokens.push(
        (options?.headers as Record<string, string> | undefined)
          ?.Authorization ?? '',
      );
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    const client = new QuizClient();
    await expect(
      client.attemptAccess('missing', 'request-id'),
    ).resolves.toBeNull();
    await client.attemptAccess('missing', 'request-id');
    expect(tokens[0]).toMatch(/^Bearer ey/);
    expect(tokens[0]).not.toBe(tokens[1]);
    expect(tokens.join(' ')).not.toContain('expired-legacy-token');
  });

  it('fails closed for an invalid key, without falling back to a legacy token', async () => {
    process.env.QUIZ_INTERNAL_JWT_PRIVATE_KEY = 'invalid';
    const fetchMock = jest.fn();
    global.fetch = fetchMock;
    await expect(
      new QuizClient().attemptAccess('missing', 'request-id'),
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requires explicit signing configuration or a migration-only credential', async () => {
    delete process.env.QUIZ_INTERNAL_JWT_PRIVATE_KEY;
    delete process.env.QUIZ_SERVICE_TOKEN;
    await expect(
      new QuizClient().attemptAccess('missing', 'request-id'),
    ).rejects.toThrow();
  });
});
