import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type {
  ApiResponse,
  LearnerAssessmentSummary,
  PageData,
  PageQuery,
} from '@lms/contracts';
import type { Request } from 'express';
import { apiResponse } from '../../common/api-response';
import {
  InternalScope,
  InternalServiceGuard,
} from '../../common/auth/internal-service.guard';
import { StatisticPageQueryPipe } from './statistic-page-query.pipe';
import { QuizStatisticService } from './quiz-statistic.service';

@Controller('api/v1/internal/courses')
@UseGuards(InternalServiceGuard)
export class QuizStatisticInternalController {
  constructor(private readonly statistics: QuizStatisticService) {}

  @Get(':id/assessments')
  @InternalScope('getLearnerAssessments')
  async listLearnerAssessments(
    @Param('id', ParseUUIDPipe) id: string,
    @Query(StatisticPageQueryPipe) query: PageQuery,
    @Req() request: Request,
  ): Promise<ApiResponse<PageData<LearnerAssessmentSummary>>> {
    const requestId = String(request.headers['x-request-id']);
    return apiResponse(
      await this.statistics.listLearnerAssessmentsInternal(
        id.toLowerCase(),
        query,
      ),
      requestId,
    );
  }
}
