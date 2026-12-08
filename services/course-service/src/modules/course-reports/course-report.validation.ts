import { BadRequestException } from '@nestjs/common';
import { object, text } from '../moderation/validation';
import { validateCourseId } from '../courses/dto/course-request.pipe';
import type { CourseReportStatus } from './course-report.entity';

export function createReportInput(value: unknown) {
  const body = object(value, ['reason', 'description']);
  if (
    body.description !== undefined &&
    (typeof body.description !== 'string' || body.description.length > 5000)
  )
    throw new BadRequestException('Invalid report description');
  return {
    reason: text(body.reason, 200),
    description:
      typeof body.description === 'string' ? body.description.trim() : '',
  };
}
export function updateReportInput(value: unknown) {
  const body = object(value, ['status', 'resolution', 'expectedVersion']);
  if (
    typeof body.status !== 'string' ||
    !['IN_REVIEW', 'RESOLVED', 'DISMISSED'].includes(body.status)
  )
    throw new BadRequestException('Invalid report status');
  if (
    !Number.isSafeInteger(body.expectedVersion) ||
    Number(body.expectedVersion) < 1
  )
    throw new BadRequestException('expectedVersion must be a positive integer');
  if (
    body.resolution !== undefined &&
    (typeof body.resolution !== 'string' || body.resolution.length > 2000)
  )
    throw new BadRequestException('Invalid report resolution');
  const terminal = body.status === 'RESOLVED' || body.status === 'DISMISSED';
  return {
    status: body.status as Exclude<CourseReportStatus, 'PENDING'>,
    expectedVersion: body.expectedVersion as number,
    resolution: terminal
      ? text(body.resolution, 2000)
      : typeof body.resolution === 'string'
        ? body.resolution.trim() || null
        : null,
  };
}
export function reportQuery(value: unknown, admin = false) {
  const query = object(
    value,
    admin ? ['page', 'limit', 'status', 'courseId'] : ['page', 'limit'],
  );
  const integer = (key: string, fallback: number, max: number) => {
    const input = query[key];
    if (
      input !== undefined &&
      (typeof input !== 'string' || !/^[1-9]\d*$/.test(input))
    )
      throw new BadRequestException('Invalid report pagination');
    const n = input === undefined ? fallback : Number(input);
    if (!Number.isSafeInteger(n) || n < 1 || n > max)
      throw new BadRequestException('Invalid report pagination');
    return n;
  };
  const page = integer('page', 1, Number.MAX_SAFE_INTEGER),
    limit = integer('limit', 20, 100);
  if (!Number.isSafeInteger((page - 1) * limit))
    throw new BadRequestException('Invalid report pagination');
  if (
    query.status !== undefined &&
    (typeof query.status !== 'string' ||
      !['PENDING', 'IN_REVIEW', 'RESOLVED', 'DISMISSED'].includes(query.status))
  )
    throw new BadRequestException('Invalid report status');
  if (query.courseId !== undefined && typeof query.courseId !== 'string')
    throw new BadRequestException('Invalid course id');
  return {
    page,
    limit,
    ...(query.status !== undefined
      ? { status: query.status as CourseReportStatus }
      : {}),
    ...(query.courseId !== undefined
      ? { courseId: validateCourseId(query.courseId as string) }
      : {}),
  };
}
