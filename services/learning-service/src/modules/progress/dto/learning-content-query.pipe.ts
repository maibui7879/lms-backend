import { Injectable } from '@nestjs/common';
import type { PipeTransform } from '@nestjs/common';
import type { LearningContentQuery } from '@lms/contracts';
import { apiError } from '../../../common/api-error';
import { validateRequest } from '../../../common/validate-request';

@Injectable()
export class LearningContentQueryPipe implements PipeTransform<
  unknown,
  LearningContentQuery
> {
  transform(value: unknown): LearningContentQuery {
    const raw =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
    const query = validateRequest(
      'LearningContentQuery',
      raw &&
        typeof raw.contentVersion === 'string' &&
        /^\d+$/.test(raw.contentVersion)
        ? { ...raw, contentVersion: Number(raw.contentVersion) }
        : value,
    );
    if (
      query.contentVersion !== undefined &&
      (!Number.isSafeInteger(query.contentVersion) || query.contentVersion < 1)
    )
      throw apiError(
        'VALIDATION_ERROR',
        'A positive integer contentVersion is required',
      );
    if (query.contentVersion !== undefined && !query.courseId)
      throw apiError('VALIDATION_ERROR', 'contentVersion requires courseId');
    return query.courseId
      ? { ...query, courseId: query.courseId.toLowerCase() }
      : query;
  }
}
