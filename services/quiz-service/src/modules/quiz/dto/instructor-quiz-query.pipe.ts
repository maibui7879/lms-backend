import { BadRequestException, Injectable } from '@nestjs/common';
import type { PipeTransform } from '@nestjs/common';
import { ContractValidationError, parseContract } from '@lms/contracts';
import type { InstructorQuizQuery } from '@lms/contracts';

@Injectable()
export class InstructorQuizQueryPipe implements PipeTransform<
  unknown,
  InstructorQuizQuery
> {
  transform(value: unknown): InstructorQuizQuery {
    const input =
      value && typeof value === 'object'
        ? { ...(value as Record<string, unknown>) }
        : {};
    for (const key of ['page', 'limit']) {
      if (input[key] === undefined) continue;
      if (
        typeof input[key] !== 'string' ||
        !/^[1-9]\d*$/.test(input[key] as string) ||
        !Number.isSafeInteger(Number(input[key]))
      )
        throw new BadRequestException({
          code: 'VALIDATION_ERROR',
          message: 'Invalid instructor quiz query',
          details: {},
        });
      input[key] = Number(input[key]);
    }

    try {
      const query = parseContract('InstructorQuizQuery', input);
      const page = query.page ?? 1;
      const limit = query.limit ?? 20;
      if (!Number.isSafeInteger((page - 1) * limit))
        throw new BadRequestException({
          code: 'VALIDATION_ERROR',
          message: 'Invalid instructor quiz query',
          details: {},
        });
      return query;
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      if (error instanceof ContractValidationError)
        throw new BadRequestException({
          code: 'VALIDATION_ERROR',
          message: 'Invalid instructor quiz query',
          details: { issues: error.issues },
        });
      throw error;
    }
  }
}
