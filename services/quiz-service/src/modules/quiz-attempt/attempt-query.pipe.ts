import { BadRequestException, Injectable } from '@nestjs/common';
import type { PipeTransform } from '@nestjs/common';
import { ContractValidationError, parseContract } from '@lms/contracts';
import type { AttemptQuery } from '@lms/contracts';

@Injectable()
export class AttemptQueryPipe implements PipeTransform<unknown, AttemptQuery> {
  transform(value: unknown): AttemptQuery & { includeCatalog?: boolean } {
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
          message: 'Invalid attempt list query',
          details: {},
        });
      input[key] = Number(input[key]);
    }
    try {
      const { includeCatalog, ...rest } = input;
      if (
        includeCatalog !== undefined &&
        includeCatalog !== 'true' &&
        includeCatalog !== 'false'
      )
        throw new BadRequestException('Invalid includeCatalog');
      const query = parseContract('AttemptQuery', rest);
      return includeCatalog === 'true'
        ? { ...query, includeCatalog: true }
        : query;
    } catch (error) {
      if (error instanceof ContractValidationError)
        throw new BadRequestException({
          code: 'VALIDATION_ERROR',
          message: 'Invalid attempt list query',
          details: { issues: error.issues },
        });
      throw error;
    }
  }
}
