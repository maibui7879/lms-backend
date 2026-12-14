import { enqueueNotification } from '../notifications/enqueue-notification';
import type { AccountStatus, UserRole } from '@lms/contracts';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as argon2 from 'argon2';
import {
  DeepPartial,
  EntityManager,
  In,
  IsNull,
  MoreThan,
  Repository,
} from 'typeorm';
import { RefreshTokenEntity } from '../auth/entities/refresh-token.entity';
import {
  ListUsersQueryDto,
  UpdateUserRoleDto,
  UpdateUserStatusDto,
} from './dto/admin-users.dto';
import {
  CreateRoleRequestDto,
  ReviewRoleRequestDto,
} from './dto/role-request.dto';
import { ChangePasswordDto, UpdateProfileDto } from './dto/update-profile.dto';
import { Role } from './dto/update-role.dto';
import {
  RoleRequestEntity,
  RoleRequestStatus,
} from './entities/role-request.entity';
import { UserAuditAction, UserAuditEntity } from './entities/user-audit.entity';
import { UserEntity } from './entities/user.entity';

export const UserStatus = {
  ACTIVE: 'ACTIVE' as AccountStatus,
  INACTIVE: 'INACTIVE' as AccountStatus,
};

export { Role, UserEntity };
export type { AccountStatus };

export interface CreateUserInput {
  email: string;
  passwordHash: string;
  displayName: string;
  role?: UserRole;
  status?: AccountStatus;
}

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(UserEntity)
    private readonly userRepo: Repository<UserEntity>,
    @InjectRepository(RoleRequestEntity)
    private readonly roleRequestRepo: Repository<RoleRequestEntity>,
    @InjectRepository(UserAuditEntity)
    private readonly auditRepo: Repository<UserAuditEntity>,
    @InjectRepository(RefreshTokenEntity)
    private readonly refreshTokenRepo: Repository<RefreshTokenEntity>,
  ) {}

  normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  toUserProfile(user: UserEntity, activeSessionsCount?: number) {
    return {
      id: user.id,
      email: user.email,
      emailVerified: Boolean(user.emailVerifiedAt),
      lastName: user.lastName ?? null,
      firstName: user.firstName ?? null,
      displayName: user.displayName,
      phoneNumber: user.phoneNumber ?? null,
      dateOfBirth: user.dateOfBirth ?? null,
      gender: user.gender ?? null,
      role: user.role,
      status: user.status,
      avatarUrl: user.avatarUrl ?? null,
      bio: user.bio ?? null,
      githubUrl: user.githubUrl ?? null,
      linkedinUrl: user.linkedinUrl ?? null,
      security: {
        activeSessionsCount: activeSessionsCount ?? 0,
        passwordChangedAt: user.passwordChangedAt
          ? user.passwordChangedAt.toISOString()
          : null,
      },
      createdAt: user.createdAt.toISOString(),
      updatedAt: user.updatedAt.toISOString(),
      version: user.version,
    };
  }

  toUserSummary(user: UserEntity) {
    return {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      role: user.role,
      status: user.status,
    };
  }

  async findByEmail(email: string): Promise<UserEntity | null> {
    return this.userRepo.findOne({
      where: { email: this.normalizeEmail(email) },
    });
  }

  async findById(id: string): Promise<UserEntity | null> {
    return this.userRepo.findOne({ where: { id } });
  }

  async createUser(
    input: CreateUserInput,
    manager?: EntityManager,
  ): Promise<UserEntity> {
    const repo = manager ? manager.getRepository(UserEntity) : this.userRepo;
    const normalizedEmail = this.normalizeEmail(input.email);

    const existing = await repo.findOne({
      where: { email: normalizedEmail },
    });
    if (existing) {
      throw new ConflictException({
        code: 'EMAIL_EXISTS',
        message: 'Email is already registered',
      });
    }

    const user = repo.create({
      email: normalizedEmail,
      passwordHash: input.passwordHash,
      displayName: input.displayName.trim(),
      role: input.role ?? Role.STUDENT,
      status: input.status ?? UserStatus.INACTIVE,
    });

    return repo.save(user);
  }

  async findOrCreateOAuthUser(input: {
    provider: 'GOOGLE' | 'GITHUB';
    providerId: string;
    email: string;
    displayName: string;
    avatarUrl?: string | null;
  }): Promise<UserEntity> {
    const normalizedEmail = this.normalizeEmail(input.email);
    const existing = await this.findByEmail(normalizedEmail);

    if (existing) {
      if (!existing.oauthProviderId) {
        existing.oauthProvider = input.provider;
        existing.oauthProviderId = input.providerId;
      }
      if (!existing.emailVerifiedAt) {
        existing.emailVerifiedAt = new Date();
      }
      if (!existing.avatarUrl && input.avatarUrl) {
        existing.avatarUrl = input.avatarUrl;
      }
      return this.userRepo.save(existing);
    }

    const created = this.userRepo.create({
      email: normalizedEmail,
      passwordHash: null,
      displayName: input.displayName.trim() || normalizedEmail.split('@')[0],
      avatarUrl: input.avatarUrl ?? null,
      role: 'STUDENT',
      status: UserStatus.ACTIVE,
      emailVerifiedAt: new Date(),
      oauthProvider: input.provider,
      oauthProviderId: input.providerId,
      version: 1,
    } as DeepPartial<UserEntity>) as UserEntity;

    return this.userRepo.save(created);
  }

  async activateUser(userId: string): Promise<UserEntity> {
    const user = await this.findById(userId);
    if (!user) {
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'User not found',
      });
    }
    user.status = UserStatus.ACTIVE;
    user.emailVerifiedAt = new Date();
    return this.userRepo.save(user);
  }

  async createRoleRequest(userId: string, dto: CreateRoleRequestDto) {
    return this.userRepo.manager.transaction(async (manager) => {
      const userRepo = manager.getRepository(UserEntity);
      const roleRequestRepo = manager.getRepository(RoleRequestEntity);
      const user = await userRepo.findOne({
        where: { id: userId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!user) {
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: 'User not found',
        });
      }

      if (user.role !== 'STUDENT') {
        throw new BadRequestException({
          code: 'VALIDATION_ERROR',
          message: `Current role (${user.role}) cannot request an upgrade to INSTRUCTOR`,
        });
      }

      const existingPending = await roleRequestRepo.findOne({
        where: { userId, status: RoleRequestStatus.PENDING },
      });
      if (existingPending) {
        throw new ConflictException({
          code: 'VERSION_CONFLICT',
          message:
            'You already have a pending request waiting for admin review',
        });
      }

      const request = roleRequestRepo.create({
        userId,
        requestedRole: Role.INSTRUCTOR,
        reason: dto.reason.trim(),
        status: RoleRequestStatus.PENDING,
      });

      const saved = await roleRequestRepo.save(request);
      await enqueueNotification(manager, {
        recipient: { kind: 'ADMINS' },
        type: 'INSTRUCTOR_REQUESTED',
        courseId: null,
        revisionId: null,
        resourceId: saved.id,
        title: 'Instructor application submitted',
        message: 'An instructor application is awaiting review.',
      });
      return saved;
    });
  }

  async getMyRoleRequests(userId: string) {
    return this.roleRequestRepo.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
  }

  async listRoleRequests(status?: RoleRequestStatus) {
    const requests = await this.roleRequestRepo.find({
      where: status ? { status } : {},
      relations: { user: true },
      order: { createdAt: 'DESC' },
    });

    return requests.map((req) => ({
      id: req.id,
      userId: req.userId,
      requestedRole: req.requestedRole,
      reason: req.reason,
      status: req.status,
      reviewedBy: req.reviewedBy ?? null,
      reviewNote: req.reviewNote ?? null,
      reviewedAt: req.reviewedAt ? req.reviewedAt.toISOString() : null,
      createdAt: req.createdAt.toISOString(),
      user: req.user
        ? {
            id: req.user.id,
            email: req.user.email,
            displayName: req.user.displayName,
            role: req.user.role,
            status: req.user.status,
            avatarUrl: req.user.avatarUrl ?? null,
          }
        : null,
    }));
  }

  async reviewRoleRequest(
    requestId: string,
    adminId: string,
    dto: ReviewRoleRequestDto,
  ) {
    return this.roleRequestRepo.manager.transaction(async (manager) => {
      const reqRepo = manager.getRepository(RoleRequestEntity);
      const userRepo = manager.getRepository(UserEntity);
      const auditRepo = manager.getRepository(UserAuditEntity);
      const tokenRepo = manager.getRepository(RefreshTokenEntity);

      const request = await reqRepo.findOne({
        where: { id: requestId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!request) {
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: 'Role request not found',
        });
      }

      if (request.status !== RoleRequestStatus.PENDING) {
        throw new BadRequestException({
          code: 'VALIDATION_ERROR',
          message: 'This request has already been reviewed',
        });
      }

      request.status = dto.decision;
      request.reviewedBy = adminId;
      request.reviewNote = dto.reviewNote?.trim() ?? null;
      request.reviewedAt = new Date();
      await reqRepo.save(request);

      if (dto.decision === RoleRequestStatus.APPROVED) {
        const targetUser = await userRepo.findOne({
          where: { id: request.userId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!targetUser) {
          throw new NotFoundException({
            code: 'NOT_FOUND',
            message: 'Target user not found',
          });
        }

        await userRepo.update(
          { id: request.userId },
          {
            role: request.requestedRole,
            version: targetUser.version + 1,
          },
        );

        await tokenRepo.update(
          { userId: request.userId, revokedAt: IsNull() },
          { revokedAt: new Date() },
        );

        await auditRepo.save(
          auditRepo.create({
            userId: request.userId,
            actorId: adminId,
            action: 'ROLE_CHANGED',
            reason:
              dto.reviewNote?.trim() ||
              `Approved role upgrade to ${request.requestedRole}`,
          }),
        );
      }

      await enqueueNotification(manager, {
        recipient: { kind: 'USER', userId: request.userId },
        type:
          dto.decision === RoleRequestStatus.APPROVED
            ? 'INSTRUCTOR_APPROVED'
            : 'INSTRUCTOR_REJECTED',
        courseId: null,
        revisionId: null,
        resourceId: request.id,
        title: 'Instructor application reviewed',
        message:
          dto.decision === RoleRequestStatus.APPROVED
            ? 'Your instructor application was approved.'
            : 'Your instructor application was rejected.',
      });
      return request;
    });
  }

  private async countActiveSessions(userId: string): Promise<number> {
    return this.refreshTokenRepo.count({
      where: {
        userId,
        revokedAt: IsNull(),
        expiresAt: MoreThan(new Date()),
      },
    });
  }

  async getProfile(userId: string) {
    const user = await this.findById(userId);
    if (!user) {
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'User not found',
      });
    }
    const activeSessionsCount = await this.countActiveSessions(userId);
    return this.toUserProfile(user, activeSessionsCount);
  }

  toPublicUserProfile(user: UserEntity) {
    return {
      id: user.id,
      firstName: user.firstName ?? null,
      lastName: user.lastName ?? null,
      displayName: user.displayName,
      role: user.role,
      avatarUrl: user.avatarUrl ?? null,
      bio: user.bio ?? null,
      githubUrl: user.githubUrl ?? null,
      linkedinUrl: user.linkedinUrl ?? null,
      createdAt: user.createdAt.toISOString(),
    };
  }

  getLearnerNames(ids: string[]) {
    return this.userRepo.find({
      select: { id: true, displayName: true },
      where: { id: In(ids), status: UserStatus.ACTIVE },
    });
  }

  async getPublicProfile(userId: string) {
    const user = await this.findById(userId);
    if (!user || user.status !== UserStatus.ACTIVE) {
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'User not found',
      });
    }

    return this.toPublicUserProfile(user);
  }
  async updateProfile(userId: string, dto: UpdateProfileDto) {
    const patch: Partial<UserEntity> = {
      version: dto.expectedVersion + 1,
    };

    if (dto.lastName !== undefined) {
      const trimmed = dto.lastName.trim();
      if (!trimmed) {
        throw new BadRequestException({
          code: 'VALIDATION_ERROR',
          message: 'lastName must not be empty',
        });
      }
      patch.lastName = trimmed;
    }

    if (dto.firstName !== undefined) {
      const trimmed = dto.firstName.trim();
      if (!trimmed) {
        throw new BadRequestException({
          code: 'VALIDATION_ERROR',
          message: 'firstName must not be empty',
        });
      }
      patch.firstName = trimmed;
    }

    if (dto.displayName !== undefined) {
      const trimmed = dto.displayName.trim();
      if (!trimmed) {
        throw new BadRequestException({
          code: 'VALIDATION_ERROR',
          message: 'displayName must not be empty',
        });
      }
      patch.displayName = trimmed;
    }

    if (dto.phoneNumber !== undefined) {
      patch.phoneNumber =
        dto.phoneNumber === null ? null : dto.phoneNumber.trim() || null;
    }

    if (dto.dateOfBirth !== undefined) {
      patch.dateOfBirth = dto.dateOfBirth ?? null;
    }

    if (dto.gender !== undefined) {
      patch.gender = dto.gender ?? null;
    }

    if (dto.bio !== undefined) {
      patch.bio = dto.bio === null ? null : dto.bio.trim() || null;
    }

    if (dto.avatarUrl !== undefined) {
      patch.avatarUrl =
        dto.avatarUrl === null ? null : dto.avatarUrl.trim() || null;
    }

    if (dto.githubUrl !== undefined) {
      patch.githubUrl =
        dto.githubUrl === null ? null : dto.githubUrl.trim() || null;
    }

    if (dto.linkedinUrl !== undefined) {
      patch.linkedinUrl =
        dto.linkedinUrl === null ? null : dto.linkedinUrl.trim() || null;
    }

    const result = await this.userRepo.update(
      { id: userId, version: dto.expectedVersion },
      patch,
    );

    if (!result.affected) {
      const exists = await this.findById(userId);
      if (!exists) {
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: 'User not found',
        });
      }
      throw new ConflictException({
        code: 'VERSION_CONFLICT',
        message: 'Profile has been modified by another request',
      });
    }

    const updated = await this.findById(userId);
    if (!updated) {
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'User not found',
      });
    }

    const activeSessionsCount = await this.countActiveSessions(userId);
    return this.toUserProfile(updated, activeSessionsCount);
  }

  async clearOptionalProfile(userId: string) {
    const user = await this.findById(userId);
    if (!user) {
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'User not found',
      });
    }

    await this.userRepo.update(
      { id: userId },
      {
        phoneNumber: null,
        dateOfBirth: null,
        gender: null,
        bio: null,
        avatarUrl: null,
        githubUrl: null,
        linkedinUrl: null,
        version: user.version + 1,
      },
    );

    const updated = await this.findById(userId);
    if (!updated) {
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'User not found',
      });
    }

    const activeSessionsCount = await this.countActiveSessions(userId);
    return this.toUserProfile(updated, activeSessionsCount);
  }

  async deactivateMyAccount(userId: string): Promise<void> {
    await this.userRepo.manager.transaction(async (manager) => {
      const userRepo = manager.getRepository(UserEntity);
      const tokenRepo = manager.getRepository(RefreshTokenEntity);
      const auditRepo = manager.getRepository(UserAuditEntity);

      const user = await userRepo.findOne({ where: { id: userId } });
      if (!user) {
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: 'User not found',
        });
      }

      await this.ensureNotLastActiveAdmin(manager, user);

      await userRepo.update(
        { id: userId },
        { status: UserStatus.INACTIVE, version: user.version + 1 },
      );

      await tokenRepo.update(
        { userId, revokedAt: IsNull() },
        { revokedAt: new Date() },
      );

      await auditRepo.save(
        auditRepo.create({
          userId,
          actorId: userId,
          action: 'STATUS_CHANGED' as UserAuditAction,
          reason: 'User deactivated their own account and profile',
        }),
      );
    });
  }

  async changePassword(userId: string, dto: ChangePasswordDto): Promise<void> {
    const user = await this.findById(userId);
    if (!user) {
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'User not found',
      });
    }

    if (!user.passwordHash) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message:
          'Account registered via OAuth does not have a local password. Use forgot-password to set one.',
      });
    }

    const isCurrentValid = await argon2.verify(
      user.passwordHash,
      dto.currentPassword,
    );
    if (!isCurrentValid) {
      throw new UnauthorizedException({
        code: 'UNAUTHORIZED',
        message: 'Current password is incorrect',
      });
    }

    if (dto.currentPassword === dto.newPassword) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'New password must be different from current password',
      });
    }

    const newPasswordHash = await argon2.hash(dto.newPassword, {
      type: argon2.argon2id,
    });

    await this.userRepo.manager.transaction(async (manager) => {
      const userRepo = manager.getRepository(UserEntity);
      const tokenRepo = manager.getRepository(RefreshTokenEntity);

      await userRepo.update(
        { id: userId },
        { passwordHash: newPasswordHash, passwordChangedAt: new Date() },
      );
      await tokenRepo.update(
        { userId, revokedAt: IsNull() },
        { revokedAt: new Date() },
      );
    });
  }

  async resetUserPassword(
    userId: string,
    newPasswordHash: string,
  ): Promise<void> {
    await this.userRepo.manager.transaction(async (manager) => {
      const userRepo = manager.getRepository(UserEntity);
      const tokenRepo = manager.getRepository(RefreshTokenEntity);

      await userRepo.update(
        { id: userId },
        { passwordHash: newPasswordHash, passwordChangedAt: new Date() },
      );
      await tokenRepo.update(
        { userId, revokedAt: IsNull() },
        { revokedAt: new Date() },
      );
    });
  }

  private async ensureNotLastActiveAdmin(
    manager: EntityManager,
    targetUser: UserEntity,
  ): Promise<void> {
    if (
      targetUser.role === 'ADMIN' &&
      targetUser.status === UserStatus.ACTIVE
    ) {
      const activeAdminCount = await manager.getRepository(UserEntity).count({
        where: { role: 'ADMIN', status: UserStatus.ACTIVE },
      });
      if (activeAdminCount <= 1) {
        throw new BadRequestException({
          code: 'VALIDATION_ERROR',
          message: 'Cannot demote or disable the last active ADMIN account',
        });
      }
    }
  }

  async listUsersPaginated(query: ListUsersQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const skip = (page - 1) * limit;

    const qb = this.userRepo.createQueryBuilder('u');

    if (query.role) {
      qb.andWhere('u.role = :role', { role: query.role });
    }
    if (query.status) {
      qb.andWhere('u.status = :status', { status: query.status });
    }
    if (query.search?.trim()) {
      const term = `%${query.search.trim()}%`;
      qb.andWhere(
        '(u.email ILIKE :term OR u.displayName ILIKE :term OR u.firstName ILIKE :term OR u.lastName ILIKE :term)',
        { term },
      );
    }

    qb.orderBy('u.createdAt', 'DESC').skip(skip).take(limit);

    const [items, total] = await qb.getManyAndCount();

    return {
      items: items.map((u) => this.toUserSummary(u)),
      page,
      limit,
      total,
    };
  }

  async adminUpdateUserStatus(
    actorId: string,
    targetUserId: string,
    dto: UpdateUserStatusDto,
  ) {
    if (actorId === targetUserId && dto.status !== UserStatus.ACTIVE) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Admin cannot disable their own account',
      });
    }

    return this.userRepo.manager.transaction(async (manager) => {
      const userRepo = manager.getRepository(UserEntity);
      const tokenRepo = manager.getRepository(RefreshTokenEntity);
      const auditRepo = manager.getRepository(UserAuditEntity);

      const user = await userRepo.findOne({ where: { id: targetUserId } });
      if (!user) {
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: 'User not found',
        });
      }

      if (dto.status !== UserStatus.ACTIVE) {
        await this.ensureNotLastActiveAdmin(manager, user);
      }

      const result = await userRepo.update(
        { id: targetUserId, version: dto.expectedVersion },
        { status: dto.status, version: dto.expectedVersion + 1 },
      );

      if (!result.affected) {
        throw new ConflictException({
          code: 'VERSION_CONFLICT',
          message: 'User record has been modified by another request',
        });
      }

      await tokenRepo.update(
        { userId: targetUserId, revokedAt: IsNull() },
        { revokedAt: new Date() },
      );

      await auditRepo.save(
        auditRepo.create({
          userId: targetUserId,
          actorId,
          action: 'STATUS_CHANGED' as UserAuditAction,
          reason: dto.reason.trim(),
        }),
      );

      const updated = await userRepo.findOne({ where: { id: targetUserId } });
      if (!updated) {
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: 'User not found',
        });
      }

      return this.toUserProfile(updated);
    });
  }

  async adminUpdateUserRole(
    actorId: string,
    targetUserId: string,
    dto: UpdateUserRoleDto,
  ) {
    return this.userRepo.manager.transaction(async (manager) => {
      const userRepo = manager.getRepository(UserEntity);
      const tokenRepo = manager.getRepository(RefreshTokenEntity);
      const auditRepo = manager.getRepository(UserAuditEntity);

      const user = await userRepo.findOne({
        where: { id: targetUserId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!user) {
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: 'User not found',
        });
      }

      if (user.version !== dto.expectedVersion) {
        throw new ConflictException({
          code: 'VERSION_CONFLICT',
          message: 'User record has been modified by another request',
        });
      }
      if (user.role === dto.role) return this.toUserProfile(user);

      if (user.role === 'ADMIN' && dto.role !== 'ADMIN') {
        await this.ensureNotLastActiveAdmin(manager, user);
      }

      const result = await userRepo.update(
        { id: targetUserId, version: dto.expectedVersion },
        { role: dto.role, version: dto.expectedVersion + 1 },
      );

      if (!result.affected) {
        throw new ConflictException({
          code: 'VERSION_CONFLICT',
          message: 'User record has been modified by another request',
        });
      }

      await tokenRepo.update(
        { userId: targetUserId, revokedAt: IsNull() },
        { revokedAt: new Date() },
      );

      await auditRepo.save(
        auditRepo.create({
          userId: targetUserId,
          actorId,
          action: 'ROLE_CHANGED',
          reason: dto.reason.trim(),
        }),
      );

      await enqueueNotification(manager, {
        recipient: { kind: 'USER', userId: targetUserId },
        type: 'ROLE_CHANGED',
        courseId: null,
        revisionId: null,
        resourceId: targetUserId,
        title: 'Role changed',
        message: 'Your account role was changed to ' + dto.role + '.',
      });
      const updated = await userRepo.findOne({ where: { id: targetUserId } });
      if (!updated) {
        throw new NotFoundException({
          code: 'NOT_FOUND',
          message: 'User not found',
        });
      }

      return this.toUserProfile(updated);
    });
  }

  async listUserAudits(userId: string, page = 1, limit = 20) {
    const user = await this.findById(userId);
    if (!user) {
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'User not found',
      });
    }

    const skip = (page - 1) * limit;
    const [items, total] = await this.auditRepo.findAndCount({
      where: { userId },
      order: { occurredAt: 'DESC' },
      skip,
      take: limit,
    });

    return {
      items: items.map((a) => ({
        id: a.id,
        userId: a.userId,
        actorId: a.actorId,
        action: a.action,
        reason: a.reason,
        occurredAt: a.occurredAt.toISOString(),
      })),
      page,
      limit,
      total,
    };
  }

  async getNotificationAdministrators() {
    const users = await this.userRepo.find({
      select: { id: true },
      where: { role: 'ADMIN', status: UserStatus.ACTIVE },
      order: { id: 'ASC' },
    });
    return { userIds: users.map((user) => user.id) };
  }

  async getInternalUserSummary(userId: string) {
    const user = await this.findById(userId);
    if (!user) {
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'User not found',
      });
    }

    return this.toUserSummary(user);
  }

  async getInternalUserAccessStatus(userId: string) {
    const user = await this.findById(userId);
    if (!user) {
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'User not found',
      });
    }

    return {
      userId: user.id,
      status: user.status,
      role: user.role,
    };
  }
}
