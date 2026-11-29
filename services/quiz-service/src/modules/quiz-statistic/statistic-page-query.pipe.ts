import { BadRequestException, Injectable } from '@nestjs/common';
import type { PipeTransform } from '@nestjs/common';
import { ContractValidationError, parseContract } from '@lms/contracts';
import type { PageQuery } from '@lms/contracts';

@Injectable()
export class StatisticPageQueryPipe implements PipeTransform<
  unknown,
  PageQuery
> {
  transform(value: unknown): PageQuery {
    const input =
      value && typeof value === 'object'
        ? { ...(value as Record<string, unknown>) }
        : {};
    for (const key of ['page', 'limit']) {
      if (input[key] === undefined) continue;
      if (
        typeof input[key] !== 'string' ||
        !/^[1-9]\d*$/.test(input[key]) ||
        !Number.isSafeInteger(Number(input[key]))
      )
        throw new BadRequestException({
          code: 'VALIDATION_ERROR',
          message: 'Invalid statistics pagination',
          details: {},
        });
      input[key] = Number(input[key]);
    }
    try {
      return parseContract('PageQuery', input);
    } catch (error) {
      if (error instanceof ContractValidationError)
        throw new BadRequestException({
          code: 'VALIDATION_ERROR',
          message: 'Invalid statistics pagination',
          details: { issues: error.issues },
        });
      throw error;
    }
  }
}
