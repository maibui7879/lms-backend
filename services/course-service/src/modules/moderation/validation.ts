import { BadRequestException } from '@nestjs/common';

export function object(
  value: unknown,
  allowed: string[],
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !allowed.includes(k))
  )
    throw new BadRequestException('Invalid request fields');
  return value as Record<string, unknown>;
}
export function text(value: unknown, max: number, optional = false): string {
  if (optional && value === undefined) return '';
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max)
    throw new BadRequestException(`Text must contain 1 to ${max} characters`);
  return value.trim();
}
export function reviewInput(value: unknown) {
  const body = object(value, ['rating', 'comment']);
  if (
    !Number.isInteger(body.rating) ||
    Number(body.rating) < 1 ||
    Number(body.rating) > 5
  )
    throw new BadRequestException('Rating must be an integer from 1 to 5');
  if (
    body.comment !== undefined &&
    (typeof body.comment !== 'string' || body.comment.length > 5000)
  )
    throw new BadRequestException('Invalid comment');
  return {
    rating: body.rating as number,
    comment: (body.comment as string | undefined)?.trim() ?? '',
  };
}
export function pagination(query: Record<string, unknown>) {
  const page = Number(query.page ?? 1),
    limit = Number(query.limit ?? 20);
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw new BadRequestException('Invalid pagination');
  return { page, limit };
}
