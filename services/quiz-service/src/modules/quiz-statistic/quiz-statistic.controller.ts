import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '@lms/auth';
import type {
  ApiResponse,
  AuthUser,
  LearnerAssessmentSummary,
  PageData,
  PageQuery,
  QuizStatisticsData,
} from '@lms/contracts';
import type { Request } from 'express';
import { apiResponse } from '../../common/api-response';
import { QuizAuthGuard } from '../../common/auth/quiz-auth.guard';
import { QuizStatisticService } from './quiz-statistic.service';
import { StatisticPageQueryPipe } from './statistic-page-query.pipe';

@Controller()
@UseGuards(QuizAuthGuard)
export class QuizStatisticController {
  constructor(private readonly statistics: QuizStatisticService) {}

  @Get('api/v1/quizzes/:id/statistics')
  async getQuizStatistics(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<QuizStatisticsData>> {
    const requestId = String(request.headers['x-request-id']);
    return apiResponse(
      await this.statistics.getQuizStatistics(id.toLowerCase(), user, {
        authorization: request.headers.authorization,
        mockUser:
          typeof request.headers['x-mock-user'] === 'string'
            ? request.headers['x-mock-user']
            : undefined,
        requestId,
      }),
      requestId,
    );
  }

  @Get('api/v1/courses/:id/assessments')
  async listLearnerAssessments(
    @Param('id', ParseUUIDPipe) id: string,
    @Query(StatisticPageQueryPipe) query: PageQuery,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<PageData<LearnerAssessmentSummary>>> {
    const requestId = String(request.headers['x-request-id']);
    return apiResponse(
      await this.statistics.listLearnerAssessments(
        id.toLowerCase(),
        query,
        user,
        {
          authorization: request.headers.authorization,
          mockUser:
            typeof request.headers['x-mock-user'] === 'string'
              ? request.headers['x-mock-user']
              : undefined,
          requestId,
        },
      ),
      requestId,
    );
  }
}
