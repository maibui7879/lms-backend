import type { AccountStatus, AuthUser, UserRole } from './auth';
import type { Uuid, ApiResponse } from './common';
import type { PageQuery, VersionRequest } from '../common/pagination';

export interface UserSummary extends AuthUser {
  displayName: string;
  status: AccountStatus;
}
export type UserGender = 'MALE' | 'FEMALE' | 'OTHER';
/** Safe profile projection for authenticated viewers; excludes contact/security fields. */
export interface PublicUserProfile {
  id: Uuid;
  firstName: string | null;
  lastName: string | null;
  displayName: string;
  role: UserRole;
  avatarUrl: string | null;
  bio: string | null;
  githubUrl: string | null;
  linkedinUrl: string | null;
  createdAt: string;
}
export interface ProfileSecurity {
  activeSessionsCount: number;
  passwordChangedAt: string | null;
}
export interface UserProfile extends UserSummary {
  emailVerified: boolean;
  firstName: string | null;
  lastName: string | null;
  phoneNumber: string | null;
  dateOfBirth: string | null;
  gender: UserGender | null;
  githubUrl: string | null;
  linkedinUrl: string | null;
  security: ProfileSecurity;
  updatedAt: string;
  avatarUrl: string | null;
  bio: string | null;
  createdAt: string;
  version: number;
}
export interface UpdateProfileRequest extends VersionRequest {
  firstName?: string;
  lastName?: string;
  phoneNumber?: string | null;
  dateOfBirth?: string | null;
  gender?: UserGender | null;
  githubUrl?: string | null;
  linkedinUrl?: string | null;
  displayName?: string;
  avatarUrl?: string | null;
  bio?: string | null;
}
export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}
export interface RefreshSessionRequest {
  refreshToken: string;
}
export interface LogoutRequest {
  refreshToken: string;
}
/** Refresh tokens rotate on every refresh; reuse revokes the token family. */
export interface SessionData {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  refreshExpiresAt: string;
  user: AuthUser;
}
export type SessionResponse = ApiResponse<SessionData>;
export type RegisterResponse = ApiResponse<UserProfile>;
export interface AdminUserQuery extends PageQuery {
  search?: string;
  role?: UserRole;
  status?: AccountStatus;
}
export interface UpdateAccountStatusRequest extends VersionRequest {
  status: AccountStatus;
  reason: string;
}
export interface UpdateUserRoleRequest extends VersionRequest {
  role: UserRole;
  reason: string;
}
export interface UserAuditData {
  id: Uuid;
  userId: Uuid;
  actorId: Uuid;
  action: 'STATUS_CHANGED' | 'ROLE_CHANGED';
  reason: string;
  occurredAt: string;
}
export type Permission =
  'COURSE_AUTHOR' | 'COURSE_REVIEW' | 'QUIZ_AUTHOR' | 'LEARN' | 'USER_ADMIN';
export const ROLE_PERMISSIONS = {
  STUDENT: ['LEARN'],
  INSTRUCTOR: ['COURSE_AUTHOR', 'QUIZ_AUTHOR'],
  ADMIN: ['COURSE_REVIEW', 'USER_ADMIN', 'COURSE_AUTHOR', 'QUIZ_AUTHOR'],
} as const satisfies Record<UserRole, readonly Permission[]>;
