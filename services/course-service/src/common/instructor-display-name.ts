import { parseContract } from '@lms/contracts';
import { createIdentityServiceToken } from './identity-service-token';

export async function instructorDisplayName(
  instructorId: string,
): Promise<string | null> {
  const base = process.env.IDENTITY_URL;
  if (!base) return null;
  try {
    const response = await fetch(
      new URL(
        `/api/v1/internal/users/${encodeURIComponent(instructorId)}`,
        base,
      ),
      {
        headers: {
          Authorization: `Bearer ${createIdentityServiceToken('getUserSummary')}`,
        },
        signal: AbortSignal.timeout(1500),
        redirect: 'error',
      },
    );
    if (!response.ok) return null;
    const { data } = (await response.json()) as { data: unknown };
    const user = parseContract('UserSummary', data);
    if (
      user.id !== instructorId ||
      user.status !== 'ACTIVE' ||
      user.role !== 'INSTRUCTOR'
    )
      return null;
    const name = user.displayName.trim();
    return name && !name.includes('@') ? name : null;
  } catch {
    // A missing profile must not block the public course.
    return null;
  }
}
