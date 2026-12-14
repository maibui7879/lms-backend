import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Put,
  Query,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { canLearn, CurrentUser } from '@lms/auth';
import { LearningAuthGuard } from '../../common/auth/learning-auth.guard';
import type {
  ApiResponse,
  AuthUser,
  CompleteItemRequest,
  CompleteLessonRequest,
  CourseChapterAccessData,
  CourseProgressData,
  ItemProgressData,
  LearningResumeData,
  LessonProgressData,
  LearningContentQuery,
  SaveResumeRequest,
} from '@lms/contracts';
import type { Response } from 'express';
import { apiError, ApiExceptionFilter } from '../../common/api-error';
import { requestId } from '../../common/request-context';
import { validateRequest } from '../../common/validate-request';
import { CompleteItemRequestPipe } from './dto/complete-item-request.pipe';
import { CompleteLessonRequestPipe } from './dto/complete-lesson-request.pipe';
import { SaveResumeRequestPipe } from './dto/save-resume-request.pipe';
import { ProgressService } from './progress.service';
import { LearningContentQueryPipe } from './dto/learning-content-query.pipe';

function contextFor(user: AuthUser, authorization: string, response: Response) {
  if (!canLearn(user)) {
    throw apiError('FORBIDDEN', 'An active learner account is required');
  }
  return { authorization, userId: user.id, requestId: requestId(response) };
}

@Controller('api/v1/learning')
@UseFilters(ApiExceptionFilter)
@UseGuards(LearningAuthGuard)
export class ProgressController {
  constructor(private readonly progress: ProgressService) {}

  @Get('lessons/:id/progress')
  async getLessonProgress(
    @Param('id') id: string,
    @Query(LearningContentQueryPipe) query: LearningContentQuery,
    @CurrentUser() user: AuthUser,
    @Headers('authorization') authorization: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ApiResponse<LessonProgressData>> {
    const context = contextFor(user, authorization, response);
    return {
      data: await this.progress.getLessonProgress(
        validateRequest('Uuid', id).toLowerCase(),
        context,
        query,
      ),
      meta: { requestId: context.requestId },
    };
  }

  @Put('lessons/:id/completion')
  async completeLesson(
    @Param('id') id: string,
    @Body(CompleteLessonRequestPipe) body: CompleteLessonRequest,
    @Query(LearningContentQueryPipe) query: LearningContentQuery,
    @CurrentUser() user: AuthUser,
    @Headers('authorization') authorization: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ApiResponse<LessonProgressData>> {
    const context = contextFor(user, authorization, response);
    return {
      data: await this.progress.completeLesson(
        validateRequest('Uuid', id).toLowerCase(),
        body,
        context,
        query,
      ),
      meta: { requestId: context.requestId },
    };
  }

  @Get('courses/:id/progress')
  async getCourseProgress(
    @Param('id') id: string,
    @Query('includePlayer') includePlayer: string | undefined,
    @Query('itemId') itemId: string | undefined,
    @CurrentUser() user: AuthUser,
    @Headers('authorization') authorization: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ApiResponse<CourseProgressData>> {
    const context = contextFor(user, authorization, response);
    const courseId = validateRequest('Uuid', id).toLowerCase();
    if (
      includePlayer !== undefined &&
      includePlayer !== 'true' &&
      includePlayer !== 'false'
    )
      throw apiError('VALIDATION_ERROR', 'Invalid includePlayer');
    return {
      data:
        includePlayer === 'true'
          ? await this.progress.getPlayerProgress(
              courseId,
              context,
              itemId === undefined
                ? undefined
                : validateRequest('Uuid', itemId).toLowerCase(),
            )
          : await this.progress.getCourseProgress(courseId, context),
      meta: { requestId: context.requestId },
    };
  }

  @Get('courses/:id/chapters/access')
  async getCourseChapterAccess(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Headers('authorization') authorization: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ApiResponse<CourseChapterAccessData>> {
    const context = contextFor(user, authorization, response);
    return {
      data: await this.progress.getCourseChapterAccess(
        validateRequest('Uuid', id).toLowerCase(),
        context,
      ),
      meta: { requestId: context.requestId },
    };
  }

  @Get('courses/:id/resume')
  async getResume(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Headers('authorization') authorization: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ApiResponse<LearningResumeData | null>> {
    const context = contextFor(user, authorization, response);
    return {
      data: await this.progress.getResume(
        validateRequest('Uuid', id).toLowerCase(),
        context,
      ),
      meta: { requestId: context.requestId },
    };
  }

  @Put('courses/:id/resume')
  async saveResume(
    @Param('id') id: string,
    @Body(SaveResumeRequestPipe) body: SaveResumeRequest,
    @CurrentUser() user: AuthUser,
    @Headers('authorization') authorization: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ApiResponse<LearningResumeData>> {
    const context = contextFor(user, authorization, response);
    return {
      data: await this.progress.saveResume(
        validateRequest('Uuid', id).toLowerCase(),
        body,
        context,
      ),
      meta: { requestId: context.requestId },
    };
  }

  @Put('items/:id/completion')
  async completeItem(
    @Param('id') id: string,
    @Body(CompleteItemRequestPipe) body: CompleteItemRequest,
    @Query(LearningContentQueryPipe) query: LearningContentQuery,
    @CurrentUser() user: AuthUser,
    @Headers('authorization') authorization: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ApiResponse<ItemProgressData>> {
    const context = contextFor(user, authorization, response);
    return {
      data: await this.progress.completeItem(
        validateRequest('Uuid', id).toLowerCase(),
        body,
        context,
        query,
      ),
      meta: { requestId: context.requestId },
    };
  }
}
