import { resolveRoute, gatewayRoutes } from './routes';

describe('resolveRoute', () => {
  it('routes the authenticated Quiz management list before the quiz id route', () => {
    expect(resolveRoute('GET', '/api/v1/quizzes/mine')).toEqual({
      service: 'quiz',
      // Gateway authenticates; QuizService enforces the instructor role and ownership.
      access: 'AUTHENTICATED',
    });
  });

  it('protects report submission and personal history, and reserves report review for admins', () => {
    for (const [method, path] of [
      ['POST', '/api/v1/courses/id/reports'],
      ['GET', '/api/v1/reports/me'],
    ])
      expect(resolveRoute(method, path)).toEqual({
        service: 'course',
        access: 'AUTHENTICATED',
      });
    for (const [method, path] of [
      ['GET', '/api/v1/admin/course-reports'],
      ['GET', '/api/v1/admin/course-reports/id'],
      ['PATCH', '/api/v1/admin/course-reports/id'],
    ])
      expect(resolveRoute(method, path)).toEqual({
        service: 'course',
        access: 'ADMIN',
      });
    expect(
      resolveRoute('DELETE', '/api/v1/admin/course-reports/id'),
    ).toBeUndefined();
    expect(resolveRoute('PATCH', '/api/v1/reports/me')).toBeUndefined();
    expect(resolveRoute('GET', '/api/v1/reports/another-user')).toBeUndefined();
  });
  it('routes course moderation to admins and learner reviews to course controllers', () => {
    for (const action of ['suspend', 'unsuspend']) {
      expect(
        resolveRoute('POST', `/api/v1/admin/courses/id/${action}`),
      ).toEqual({
        service: 'course',
        access: 'ADMIN',
      });
      expect(
        resolveRoute('PATCH', `/api/v1/admin/courses/id/${action}`),
      ).toBeUndefined();
    }
    expect(resolveRoute('GET', '/api/v1/admin/courses/id')).toEqual({
      service: 'course',
      access: 'ADMIN',
    });
    for (const suffix of ['learner-reviews', 'rating'])
      expect(resolveRoute('GET', `/api/v1/courses/id/${suffix}`)).toEqual({
        service: 'course',
        access: 'PUBLIC',
      });
    expect(resolveRoute('POST', '/api/v1/courses/id/learner-reviews')).toEqual({
      service: 'course',
      access: 'AUTHENTICATED',
    });
    for (const method of ['GET', 'PATCH', 'DELETE'])
      expect(
        resolveRoute(method, '/api/v1/courses/id/learner-reviews/me'),
      ).toEqual({ service: 'course', access: 'AUTHENTICATED' });
  });
  it('resolves every implemented public controller route', () => {
    for (const endpoint of gatewayRoutes) {
      expect(
        resolveRoute(
          endpoint.method.toUpperCase(),
          endpoint.path.replace(/\{[^}]+\}/g, 'example-id'),
        ),
      ).toEqual({ service: endpoint.service, access: endpoint.access });
    }
  });

  it('exposes implemented Quiz authoring, delivery and statistics endpoints', () => {
    expect(resolveRoute('POST', '/api/v1/quizzes')?.service).toBe('quiz');
    expect(resolveRoute('GET', '/api/v1/quizzes/id')?.service).toBe('quiz');
    expect(resolveRoute('GET', '/api/v1/users/id/profile')).toEqual({
      service: 'identity',
      access: 'AUTHENTICATED',
    });
    expect(resolveRoute('GET', '/api/v1/courses/id/assessments')).toEqual({
      service: 'quiz',
      access: 'AUTHENTICATED',
    });
    expect(resolveRoute('GET', '/api/v1/users/me')).toEqual({
      service: 'identity',
      access: 'AUTHENTICATED',
    });
    expect(resolveRoute('POST', '/api/v1/users/me/password')?.service).toBe(
      'identity',
    );
    expect(
      resolveRoute('GET', '/api/v1/learning/courses/id/me/quiz-scores')
        ?.service,
    ).toBe('learning');
  });

  it('keeps Quiz attempt history literal routing and internal APIs private', () => {
    expect(resolveRoute('GET', '/api/v1/attempts/me')).toEqual({
      service: 'quiz',
      access: 'AUTHENTICATED',
    });
    for (const path of [
      '/api/v1/internal/attempts/id/graded',
      '/api/v1/internal/attempts/id/access',
      '/api/v1/internal/quizzes/id/recommendation-context',
      '/api/v1/internal/courses/id/assessments',
    ])
      expect(resolveRoute('GET', path)).toBeUndefined();
  });

  it.each([
    'public-key',
    'google',
    'google/callback',
    'github',
    'github/callback',
  ])('allows public auth GET %s', (path) => {
    expect(resolveRoute('GET', `/api/v1/auth/${path}`)).toEqual({
      service: 'identity',
      access: 'PUBLIC',
    });
  });
  it.each(['verify-email', 'resend-otp', 'forgot-password', 'reset-password'])(
    'allows public auth POST %s',
    (path) => {
      expect(resolveRoute('POST', `/api/v1/auth/${path}`)?.access).toBe(
        'PUBLIC',
      );
    },
  );
  it('includes protected Identity controller routes and prefers literals', () => {
    for (const method of ['GET', 'POST'])
      expect(
        resolveRoute(method, '/api/v1/users/me/role-requests')?.access,
      ).toBe('AUTHENTICATED');
    expect(resolveRoute('POST', '/api/v1/auth/logout-all')?.access).toBe(
      'AUTHENTICATED',
    );
    expect(
      resolveRoute('GET', '/api/v1/admin/users/role-requests')?.access,
    ).toBe('ADMIN');
    expect(
      resolveRoute('PATCH', '/api/v1/admin/users/role-requests/123/review')
        ?.access,
    ).toBe('ADMIN');
    expect(
      resolveRoute('GET', '/api/v1/notifications/unread-count')?.service,
    ).toBe('notification');
  });
  it.each([
    '/api/v1/unknown',
    '/api/v1/internal/users/123',
    '/api/v1/courses/api/v1/internal',
    '/api/v1/auth/../auth/login',
    '/api/v1/auth/%2e%2e/login',
    '/api/v1/auth%2flogin',
    '/api/v1/auth%5clogin',
    '/api/v1/auth/%252e%252e/login',
    '/api/v1/auth%252flogin',
    '/api/v1/auth/login?x=1',
    '/api/v1/auth/%zz',
    '/api/v1/auth/./login',
    '/api/v1/courses/%2e',
    '/api/v1/auth//login',
  ])('rejects unknown or unsafe path %s', (path) =>
    expect(resolveRoute('POST', path)).toBeUndefined(),
  );
  it('rejects wrong methods', () => {
    expect(resolveRoute('DELETE', '/api/v1/auth/login')).toBeUndefined();
    expect(
      resolveRoute('POST', '/api/v1/auth/google/callback'),
    ).toBeUndefined();
  });
});
