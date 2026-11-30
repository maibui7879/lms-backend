import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AuthUser, CourseReportData } from '@lms/contracts';
import { DataSource, QueryFailedError } from 'typeorm';
import { Course } from '../courses/entities/course.entity';
import { persistNotificationRequested } from '../notifications/persist-notification-requested';
import { CourseReport, CourseReportAction } from './course-report.entity';
import {
  createReportInput,
  reportQuery,
  updateReportInput,
} from './course-report.validation';

export function courseReportData(row: CourseReport): CourseReportData {
  return {
    id: row.id,
    courseId: row.courseId,
    reporterId: row.reporterId,
    reason: row.reason,
    description: row.description,
    status: row.status,
    resolution: row.resolution,
    reviewedBy: row.reviewedBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    version: row.version,
  };
}

@Injectable()
export class CourseReportsService {
  constructor(private readonly db: DataSource) {}
  private active(user: AuthUser) {
    if (user.status !== 'ACTIVE')
      throw new ForbiddenException('Active account required');
  }
  private admin(user: AuthUser) {
    this.active(user);
    if (user.role !== 'ADMIN') throw new ForbiddenException('Admin required');
  }
  async create(courseId: string, value: unknown, user: AuthUser) {
    this.active(user);
    const input = createReportInput(value);
    try {
      return await this.db.transaction(async (manager) => {
        const course = await manager.findOne(Course, {
          where: { id: courseId },
          lock: { mode: 'pessimistic_read' },
        });
        if (!course || course.status !== 'PUBLISHED')
          throw new NotFoundException('Published course not found');
        if (course.instructorId === user.id)
          throw new ForbiddenException('Owners cannot report their course');
        const row = await manager.save(
          CourseReport,
          manager.create(CourseReport, {
            courseId,
            reporterId: user.id,
            ...input,
            status: 'PENDING',
            resolution: null,
            reviewedBy: null,
            resolvedAt: null,
            version: 1,
          }),
        );
        await persistNotificationRequested(manager, {
          recipient: { kind: 'ADMINS' },
          type: 'REPORT_SUBMITTED',
          courseId,
          revisionId: null,
          resourceId: row.id,
          title: 'Course report submitted',
          message: 'A course report is awaiting review.',
        });
        return courseReportData(row);
      });
    } catch (error) {
      if (error instanceof QueryFailedError) {
        const failure = error.driverError as {
          code?: string;
          constraint?: string;
        };
        if (
          failure.code === '23505' &&
          failure.constraint === 'UQ_course_reports_unresolved'
        )
          throw new ConflictException({
            code: 'REPORT_ALREADY_PENDING',
            message: 'An unresolved report already exists for this course',
            details: {},
          });
      }
      throw error;
    }
  }
  async mine(query: unknown, user: AuthUser) {
    this.active(user);
    const { page, limit } = reportQuery(query);
    return this.page({ reporterId: user.id }, page, limit);
  }
  async list(query: unknown, user: AuthUser) {
    this.admin(user);
    const { page, limit, status, courseId } = reportQuery(query, true);
    return this.page(
      { ...(status ? { status } : {}), ...(courseId ? { courseId } : {}) },
      page,
      limit,
    );
  }
  private async page(
    where: import('typeorm').FindOptionsWhere<CourseReport>,
    page: number,
    limit: number,
  ) {
    const [rows, total] = await this.db
      .getRepository(CourseReport)
      .findAndCount({
        where,
        order: { createdAt: 'DESC', id: 'DESC' },
        skip: (page - 1) * limit,
        take: limit,
      });
    return { items: rows.map(courseReportData), total, page, limit };
  }
  async detail(id: string, user: AuthUser) {
    this.admin(user);
    const row = await this.db.getRepository(CourseReport).findOneBy({ id });
    if (!row) throw new NotFoundException('Course report not found');
    return courseReportData(row);
  }
  async update(id: string, value: unknown, user: AuthUser) {
    this.admin(user);
    const input = updateReportInput(value);
    return this.db.transaction(async (manager) => {
      const row = await manager.findOne(CourseReport, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!row) throw new NotFoundException('Course report not found');
      if (row.version !== input.expectedVersion)
        throw new ConflictException({
          code: 'VERSION_CONFLICT',
          message: 'Report was changed by another request',
          details: {
            expectedVersion: input.expectedVersion,
            currentVersion: row.version,
          },
        });
      if (
        !['PENDING', 'IN_REVIEW'].includes(row.status) ||
        row.status === input.status
      )
        throw new ConflictException({
          code: 'INVALID_REPORT_TRANSITION',
          message: 'Invalid report transition',
          details: {},
        });
      const fromStatus = row.status;
      row.status = input.status;
      row.resolution = input.resolution;
      row.reviewedBy = user.id;
      row.version += 1;
      const terminal = row.status === 'RESOLVED' || row.status === 'DISMISSED';
      row.resolvedAt = terminal ? new Date() : null;
      const saved = await manager.save(CourseReport, row);
      await manager.save(CourseReportAction, {
        reportId: id,
        actorId: user.id,
        fromStatus,
        toStatus: row.status,
        resolution: row.resolution,
        version: row.version,
      });
      if (terminal)
        await persistNotificationRequested(manager, {
          recipient: { kind: 'USER', userId: row.reporterId },
          type: 'REPORT_RESOLVED',
          courseId: row.courseId,
          revisionId: null,
          resourceId: row.id,
          title: 'Course report reviewed',
          message: 'Your course report has been reviewed.',
        });
      return courseReportData(saved);
    });
  }
}
