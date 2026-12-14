import {
  Controller,
  Get,
  Headers,
  Query,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '@lms/auth';
import { LearningAuthGuard } from '../../../common/auth/learning-auth.guard';
import type {
  ApiResponse,
  AuthUser,
  LearningDashboardData,
} from '@lms/contracts';
import type { Response } from 'express';
import { apiError, ApiExceptionFilter } from '../../../common/api-error';
import { requestId } from '../../../common/request-context';
import { CourseClient } from '../../../integrations/course.client';
import { ProgressService } from '../progress.service';
import { sortRecentQuizzes } from '../rules/recent-quiz';

@Controller('api/v1/learning/me/dashboard')
@UseFilters(ApiExceptionFilter)
@UseGuards(LearningAuthGuard)
export class DashboardController {
  constructor(
    private readonly course: CourseClient,
    private readonly progress: ProgressService,
  ) {}

  @Get()
  async getDashboard(
    @CurrentUser() user: AuthUser,
    @Headers('authorization') authorization: string,
    @Res({ passthrough: true }) response: Response,
    @Query('includeChapters') includeChapters?: string,
    @Query('includeQuizzes') includeQuizzes?: string,
  ): Promise<ApiResponse<LearningDashboardData>> {
    if (user.status !== 'ACTIVE')
      throw apiError('FORBIDDEN', 'An active account is required');

    const context = {
      userId: user.id,
      authorization,
      requestId: requestId(response),
    };
    const enrolled = [];
    for await (const { enrollment, course } of this.course.enrolledCourses(
      context,
    )) {
      enrolled.push({
        enrollment: { ...enrollment, publishedVersion: course.contentVersion },
        title: course.title,
      });
    }
    const entries = await this.progress.dashboardCoursesBatch(
      enrolled,
      context,
      includeChapters === 'true',
      includeQuizzes === 'true',
    );
    const courses = entries.map((entry) => entry.course);
    const recentQuizzes = entries.flatMap((entry) => entry.recentQuizzes);

    if (includeQuizzes !== 'true')
      courses.sort(
        (a, b) =>
          Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt) ||
          a.courseId.localeCompare(b.courseId),
      );
    recentQuizzes.sort(sortRecentQuizzes);
    return {
      data: {
        courses,
        recentQuizzes: recentQuizzes.slice(0, 10),
        updatedAt: courses[0]?.lastActivityAt ?? new Date().toISOString(),
      },
      meta: { requestId: context.requestId },
    };
  }
}
