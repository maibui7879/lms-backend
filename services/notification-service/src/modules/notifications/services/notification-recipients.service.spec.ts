import { generateKeyPairSync } from 'node:crypto';
import { NotificationRecipientsService } from './notification-recipients.service';

describe('Notification admin lookup', () => {
  const previous = { ...process.env };
  const previousFetch = global.fetch;
  beforeEach(() => {
    process.env.IDENTITY_URL = 'http://identity.test';
    process.env.IDENTITY_INTERNAL_JWT_PRIVATE_KEY = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
  });
  afterEach(() => {
    process.env = { ...previous };
    global.fetch = previousFetch;
  });
  it('uses only the admin-recipient scope and validates administrator IDs', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    global.fetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
      const authorization = (
        init?.headers as Record<string, string> | undefined
      )?.Authorization;
      if (!authorization) throw new Error('Missing service authorization');
      const token = authorization.split(' ')[1];
      const claims = JSON.parse(
        Buffer.from(token.split('.')[1], 'base64url').toString(),
      ) as Record<string, unknown>;
      expect(claims.scope).toBe('getNotificationAdministrators');
      expect(claims.sub).toBe('notification-service');
      return Response.json({ data: { userIds: [id] } });
    }) as typeof fetch;
    await expect(
      new NotificationRecipientsService().administrators(),
    ).resolves.toEqual([id]);
  });
  it('retries 503 once but never retries 403 in the same request', async () => {
    const call = jest.fn(async () => new Response('', { status: 503 }));
    global.fetch = call;
    await expect(
      new NotificationRecipientsService().administrators(),
    ).rejects.toThrow();
    expect(call).toHaveBeenCalledTimes(2);
    call
      .mockClear()
      .mockImplementation(async () => new Response('', { status: 403 }));
    await expect(
      new NotificationRecipientsService().administrators(),
    ).rejects.toThrow();
    expect(call).toHaveBeenCalledTimes(1);
  });
  it('fails closed when there are no active admins', async () => {
    global.fetch = jest.fn(async () =>
      Response.json({ data: { userIds: [] } }),
    );
    await expect(
      new NotificationRecipientsService().administrators(),
    ).rejects.toThrow('No active');
  });
});
