import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '@lms/auth';
import { CourseAuthGuard } from '../../common/course-auth.guard';
import type {
  ApiResponse,
  AuthUser,
  EnrollmentRestartAvailability,
  EnrollmentSnapshotData,
  EnrolledCourseData,
  PageData,
  PageQuery,
} from '@lms/contracts';
import type { Request } from 'express';
import { EnrollmentsService } from './enrollments.service';
import { EnrollmentQueryPipe } from './dto/enrollment-query.pipe';
import { validateCourseId } from '../courses/dto/course-request.pipe';

@Controller('api/v1')
export class EnrollmentsController {
  constructor(private readonly enrollments: EnrollmentsService) {}

  @Post('courses/:id/enrollments')
  @UseGuards(CourseAuthGuard)
  async create(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<EnrollmentSnapshotData>> {
    return {
      data: await this.enrollments.create(validateCourseId(id), user),
      meta: { requestId: String(request.headers['x-request-id']) },
    };
  }

  @Get('enrollments/me')
  @UseGuards(CourseAuthGuard)
  async listMine(
    @Query(new EnrollmentQueryPipe()) query: PageQuery,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<PageData<EnrolledCourseData>>> {
    return {
      data: await this.enrollments.listMine(user, query),
      meta: { requestId: String(request.headers['x-request-id']) },
    };
  }

  @Get('courses/:id/enrollments/restart')
  @UseGuards(CourseAuthGuard)
  async restartAvailability(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<EnrollmentRestartAvailability>> {
    return {
      data: await this.enrollments.restartAvailability(
        validateCourseId(id),
        user,
      ),
      meta: { requestId: String(request.headers['x-request-id']) },
    };
  }

  @Post('courses/:id/enrollments/:enrollmentId/restart')
  @UseGuards(CourseAuthGuard)
  async restart(
    @Param('id') id: string,
    @Param('enrollmentId') enrollmentId: string,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<EnrollmentSnapshotData>> {
    const requestId = String(request.headers['x-request-id']);
    return {
      data: await this.enrollments.restart(
        validateCourseId(id),
        validateCourseId(enrollmentId),
        user,
        requestId,
      ),
      meta: { requestId },
    };
  }

  @Delete('enrollments/:id')
  @UseGuards(CourseAuthGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async cancel(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<void> {
    await this.enrollments.cancel(id, user);
  }
}
