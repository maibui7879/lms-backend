import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '@lms/auth';
import { parseContract } from '@lms/contracts';
import type {
  ApiResponse,
  AuthUser,
  StartAttemptData,
  StartAttemptRequest,
} from '@lms/contracts';
import type { Request } from 'express';
import { QuizAuthGuard } from '../../common/auth/quiz-auth.guard';
import { QuizAttemptService } from './quiz-attempt.service';

@Controller('api/v1/quizzes')
@UseGuards(QuizAuthGuard)
export class QuizAttemptController {
  constructor(private readonly attempts: QuizAttemptService) {}

  @Post(':id/attempts')
  async start(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() rawBody: unknown,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<StartAttemptData>> {
    if (typeof key !== 'string' || key.length < 1 || key.length > 128)
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Idempotency-Key must have 1 to 128 characters',
        details: {},
      });
    let body: StartAttemptRequest;
    try {
      body = parseContract('StartAttemptRequest', rawBody);
    } catch {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Start attempt body must be an empty object',
        details: {},
      });
    }
    return this.attempts.start(id.toLowerCase(), body, key, user, {
      authorization: request.headers.authorization,
      mockUser:
        typeof request.headers['x-mock-user'] === 'string'
          ? request.headers['x-mock-user']
          : undefined,
      requestId: String(request.headers['x-request-id']),
    });
  }
}
