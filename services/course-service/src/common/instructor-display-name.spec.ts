import { instructorDisplayName } from './instructor-display-name';
import { createIdentityServiceToken } from './identity-service-token';
jest.mock('./identity-service-token', () => ({
  createIdentityServiceToken: jest.fn(() => 'test'),
}));
const id = '12345678-1234-4321-8123-123456789abc';
const user = {
  id,
  status: 'ACTIVE',
  role: 'INSTRUCTOR',
  displayName: 'Nguyễn An',
  email: 'an@example.com',
};
const prev = process.env.IDENTITY_URL;
beforeEach(() => {
  process.env.IDENTITY_URL = 'http://identity.test';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (prev === undefined) delete process.env.IDENTITY_URL;
  else process.env.IDENTITY_URL = prev;
});
it('returns only the published instructor name', async () => {
  jest.spyOn(global, 'fetch').mockResolvedValue(Response.json({ data: user }));
  await expect(instructorDisplayName(id)).resolves.toBe(user.displayName);
  expect(createIdentityServiceToken).toHaveBeenCalledWith('getUserSummary');
});
it.each([
  { status: 'INACTIVE' },
  { role: 'STUDENT' },
  { id: '12345678-1234-4321-8123-123456789abd' },
  { displayName: user.email },
])('omits unavailable or mismatched names %j', async (change) => {
  jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(Response.json({ data: { ...user, ...change } }));
  await expect(instructorDisplayName(id)).resolves.toBeNull();
});
it('does not block courses when Identity fails', async () => {
  jest.spyOn(global, 'fetch').mockRejectedValue(new Error('timeout'));
  await expect(instructorDisplayName(id)).resolves.toBeNull();
});
