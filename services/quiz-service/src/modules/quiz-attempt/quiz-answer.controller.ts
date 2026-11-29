import {
  BadRequestException,
  Body,
  Controller,
  Param,
  ParseUUIDPipe,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '@lms/auth';
import { parseContract } from '@lms/contracts';
import type {
  ApiResponse,
  AuthUser,
  QuizAttemptData,
  SaveAnswersRequest,
} from '@lms/contracts';
import type { Request } from 'express';
import { QuizAuthGuard } from '../../common/auth/quiz-auth.guard';
import { apiResponse } from '../../common/api-response';
import { QuizAttemptService } from './quiz-attempt.service';

@Controller('api/v1/attempts')
@UseGuards(QuizAuthGuard)
export class QuizAnswerController {
  constructor(private readonly attempts: QuizAttemptService) {}

  @Put(':id/answers')
  async save(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() rawBody: unknown,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<QuizAttemptData>> {
    let body: SaveAnswersRequest;
    try {
      body = parseContract('SaveAnswersRequest', rawBody);
    } catch {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid answers request',
        details: {},
      });
    }
    const requestId = String(request.headers['x-request-id']);
    return apiResponse(
      await this.attempts.saveAnswers(id.toLowerCase(), body, user),
      requestId,
    );
  }
}
