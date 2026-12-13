import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '@lms/auth';
import { parseContract } from '@lms/contracts';
import type {
  ApiResponse,
  AttemptQuery,
  AuthUser,
  PageData,
  QuizAttemptData,
  QuizAttemptSummaryData,
  QuizResultV2Data,
  QuizReviewData,
  SaveAnswersRequest,
  StartAttemptData,
  SubmitAttemptRequest,
} from '@lms/contracts';
import type { Request } from 'express';
import { QuizAuthGuard } from '../../common/auth/quiz-auth.guard';
import { apiResponse } from '../../common/api-response';
import { QuizAttemptService } from './quiz-attempt.service';
import { AttemptQueryPipe } from './attempt-query.pipe';

@Controller('api/v1/attempts')
@UseGuards(QuizAuthGuard)
export class QuizAnswerController {
  constructor(private readonly attempts: QuizAttemptService) {}

  @Get('me')
  async listMine(
    @Query(AttemptQueryPipe) query: AttemptQuery & { includeCatalog?: boolean },
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<PageData<QuizAttemptSummaryData>>> {
    const requestId = String(request.headers['x-request-id']);
    const { includeCatalog, ...filters } = query;
    const [page, catalog] = await Promise.all([
      this.attempts.listMine(filters, user),
      includeCatalog
        ? this.attempts.catalog(user, {
            requestId,
            authorization: request.headers.authorization,
            mockUser: request.get('x-mock-user'),
          })
        : undefined,
    ]);
    return apiResponse(catalog ? { ...page, catalog } : page, requestId);
  }

  @Get(':id/review')
  async review(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<QuizReviewData>> {
    return apiResponse(
      await this.attempts.getReview(id.toLowerCase(), user),
      String(request.headers['x-request-id']),
    );
  }

  @Get(':id/result')
  async result(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<QuizResultV2Data>> {
    return apiResponse(
      await this.attempts.getResult(id.toLowerCase(), user),
      String(request.headers['x-request-id']),
    );
  }

  @Get(':id')
  async get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<StartAttemptData>> {
    return apiResponse(
      await this.attempts.get(
        id.toLowerCase(),
        user,
        String(request.headers['x-request-id']),
      ),
      String(request.headers['x-request-id']),
    );
  }

  @Post(':id/submit')
  @HttpCode(HttpStatus.OK)
  async submit(
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() rawBody: unknown,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<QuizResultV2Data>> {
    if (typeof key !== 'string' || key.length < 1 || key.length > 128)
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Idempotency-Key must have 1 to 128 characters',
        details: {},
      });
    let body: SubmitAttemptRequest;
    try {
      body = parseContract('SubmitAttemptRequest', rawBody);
    } catch {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid submit request',
        details: {},
      });
    }
    return this.attempts.submit(
      id.toLowerCase(),
      body,
      key,
      user,
      String(request.headers['x-request-id']),
    );
  }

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
      await this.attempts.saveAnswers(id.toLowerCase(), body, user, requestId),
      requestId,
    );
  }
}
