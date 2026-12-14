import { BadRequestException, Injectable } from '@nestjs/common';
import type { PipeTransform } from '@nestjs/common';
import { ContractValidationError, parseContract } from '@lms/contracts';
import type { InstructorQuizQuery } from '@lms/contracts';

@Injectable()
export class InstructorQuizQueryPipe implements PipeTransform<
  unknown,
  InstructorQuizQuery
> {
  transform(
    value: unknown,
  ): InstructorQuizQuery & { includeLocations?: boolean; editor?: boolean } {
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
      const { includeLocations, editor, ...rest } = input;
      if (
        includeLocations !== undefined &&
        includeLocations !== 'true' &&
        includeLocations !== 'false'
      )
        throw new BadRequestException('Invalid includeLocations');
      const query = parseContract('InstructorQuizQuery', rest);
      const page = query.page ?? 1;
      const limit = query.limit ?? 20;
      if (!Number.isSafeInteger((page - 1) * limit))
        throw new BadRequestException({
          code: 'VALIDATION_ERROR',
          message: 'Invalid instructor quiz query',
          details: {},
        });
      if (editor !== undefined) {
        if (
          editor !== 'true' ||
          !query.courseId ||
          includeLocations !== undefined
        )
          throw new BadRequestException('Invalid editor query');
        return { ...query, editor: true };
      }
      return includeLocations === 'true'
        ? { ...query, includeLocations: true }
        : query;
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
