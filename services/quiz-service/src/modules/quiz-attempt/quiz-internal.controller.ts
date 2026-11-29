import {
  BadRequestException,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { parseContract } from '@lms/contracts';
import type {
  ApiResponse,
  AttemptAccessData,
  GradedAssessmentSummary,
  QuizRecommendationContext,
  QuizRecommendationContextQuery,
} from '@lms/contracts';
import type { Request } from 'express';
import { apiResponse } from '../../common/api-response';
import {
  InternalScope,
  InternalServiceGuard,
} from '../../common/auth/internal-service.guard';
import { QuizInternalService } from './quiz-internal.service';

@Controller('api/v1/internal')
@UseGuards(InternalServiceGuard)
export class QuizInternalController {
  constructor(private readonly internal: QuizInternalService) {}

  @Get('attempts/:id/graded')
  @InternalScope('getAssessmentSummary')
  async gradedAssessment(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: Request,
  ): Promise<ApiResponse<GradedAssessmentSummary>> {
    const requestId = String(request.headers['x-request-id']);
    return apiResponse(
      await this.internal.gradedAssessment(id.toLowerCase()),
      requestId,
    );
  }

  @Get('attempts/:id/access')
  @InternalScope('getAttemptAccess')
  async attemptAccess(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: Request,
  ): Promise<ApiResponse<AttemptAccessData>> {
    const requestId = String(request.headers['x-request-id']);
    return apiResponse(
      await this.internal.attemptAccess(id.toLowerCase()),
      requestId,
    );
  }

  @Get('quizzes/:id/recommendation-context')
  @InternalScope('getQuizRecommendationContext')
  async recommendationContext(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() rawQuery: Record<string, unknown>,
    @Req() request: Request,
  ): Promise<ApiResponse<QuizRecommendationContext>> {
    let query: QuizRecommendationContextQuery;
    try {
      query = parseContract('QuizRecommendationContextQuery', {
        ...rawQuery,
        assessmentVersion:
          typeof rawQuery.assessmentVersion === 'string' &&
          /^\d+$/.test(rawQuery.assessmentVersion)
            ? Number(rawQuery.assessmentVersion)
            : rawQuery.assessmentVersion,
      });
    } catch {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid recommendation context query',
        details: {},
      });
    }
    const requestId = String(request.headers['x-request-id']);
    return apiResponse(
      await this.internal.recommendationContext(id.toLowerCase(), {
        courseId: query.courseId.toLowerCase(),
        userId: query.userId.toLowerCase(),
        assessmentVersion: query.assessmentVersion,
      }),
      requestId,
    );
  }
}
