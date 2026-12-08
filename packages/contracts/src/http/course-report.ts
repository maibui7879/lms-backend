import type { PageQuery, VersionRequest } from '../common/pagination';
import type { Uuid } from './common';

export type CourseReportStatus =
  'PENDING' | 'IN_REVIEW' | 'RESOLVED' | 'DISMISSED';

export interface CreateCourseReportRequest {
  reason: string;
  description?: string;
}

export interface CourseReportQuery extends PageQuery {
  status?: CourseReportStatus;
  courseId?: Uuid;
}

export type UpdateCourseReportRequest = VersionRequest &
  (
    | { status: 'IN_REVIEW'; resolution?: string }
    | { status: 'RESOLVED' | 'DISMISSED'; resolution: string }
  );

export interface CourseReportData {
  id: Uuid;
  courseId: Uuid;
  reporterId: Uuid;
  reason: string;
  description: string;
  status: CourseReportStatus;
  resolution: string | null;
  reviewedBy: Uuid | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  version: number;
}
