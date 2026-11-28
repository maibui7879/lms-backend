import { Test } from '@nestjs/testing';
import { UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import request from 'supertest';
import { UsersController } from '../src/modules/users/users.controller';
import { UsersService } from '../src/modules/users/users.service';
import { UserEntity } from '../src/modules/users/entities/user.entity';
import { RoleRequestEntity } from '../src/modules/users/entities/role-request.entity';
import { UserAuditEntity } from '../src/modules/users/entities/user-audit.entity';
import { RefreshTokenEntity } from '../src/modules/auth/entities/refresh-token.entity';
import { JwtAuthGuard, RolesGuard } from '../src/common/auth/guards';

describe('Public profile HTTP projection', () => {
  const id = '888d3acd-f072-4ba6-bcb9-b5d6396f6fa4';
  const repo = { findOne: jest.fn() };
  let app: INestApplication;
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        UsersService,
        ...[
          UserEntity,
          RoleRequestEntity,
          UserAuditEntity,
          RefreshTokenEntity,
        ].map((entity) => ({
          provide: getRepositoryToken(entity),
          useValue: repo,
        })),
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          if (!context.switchToHttp().getRequest().headers.authorization)
            throw new UnauthorizedException();
          return true;
        },
      })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    await app.init();
  });
  beforeEach(() =>
    repo.findOne.mockResolvedValue({
      id,
      status: 'ACTIVE',
      role: 'STUDENT',
      displayName: 'Test User',
      createdAt: new Date('2026-01-01'),
      email: 'private@example.com',
      passwordHash: 'secret',
      phoneNumber: 'private',
      dateOfBirth: '2000-01-01',
    }),
  );
  afterAll(async () => app?.close());
  for (const suffix of ['', '/profile']) {
    it(`returns only safe fields ${suffix}`, async () => {
      const { body } = await request(app.getHttpServer())
        .get(`/api/v1/users/${id}${suffix}`)
        .set('Authorization', 'test')
        .expect(200);
      expect(Object.keys(body).sort()).toEqual(
        [
          'id',
          'firstName',
          'lastName',
          'displayName',
          'role',
          'avatarUrl',
          'bio',
          'githubUrl',
          'linkedinUrl',
          'createdAt',
        ].sort(),
      );
      expect(body.id).toBe(id);
    });
    it(`requires authentication ${suffix}`, () =>
      request(app.getHttpServer())
        .get(`/api/v1/users/${id}${suffix}`)
        .expect(401));
    it(`rejects invalid UUID ${suffix}`, () =>
      request(app.getHttpServer())
        .get(`/api/v1/users/not-a-uuid${suffix}`)
        .set('Authorization', 'test')
        .expect(400));
    it(`hides missing users ${suffix}`, async () => {
      repo.findOne.mockResolvedValue(null);
      await request(app.getHttpServer())
        .get(`/api/v1/users/${id}${suffix}`)
        .set('Authorization', 'test')
        .expect(404);
    });
    it(`hides inactive users ${suffix}`, async () => {
      repo.findOne.mockResolvedValue({ id, status: 'INACTIVE' });
      await request(app.getHttpServer())
        .get(`/api/v1/users/${id}${suffix}`)
        .set('Authorization', 'test')
        .expect(404);
    });
  }
});
