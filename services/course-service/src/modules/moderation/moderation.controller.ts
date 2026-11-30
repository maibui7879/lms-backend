import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '@lms/auth';
import type { AuthUser } from '@lms/contracts';
import type { Request } from 'express';
import { CourseAuthGuard } from '../../common/course-auth.guard';
import { validateCourseId } from '../courses/dto/course-request.pipe';
import { ModerationService } from './moderation.service';

@Controller('api/v1')
export class ModerationController {
  constructor(private readonly service: ModerationService) {}
  private response<T>(data: T, request: Request) {
    return {
      data,
      meta: { requestId: String(request.headers['x-request-id']) },
    };
  }
  @Post('admin/courses/:id/suspend')
  @HttpCode(200)
  @UseGuards(CourseAuthGuard)
  async suspend(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.response(
      await this.service.moderate(validateCourseId(id), true, body, user),
      req,
    );
  }
  @Post('admin/courses/:id/unsuspend')
  @HttpCode(200)
  @UseGuards(CourseAuthGuard)
  async unsuspend(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.response(
      await this.service.moderate(validateCourseId(id), false, body, user),
      req,
    );
  }
  @Get('admin/courses/:id')
  @UseGuards(CourseAuthGuard)
  async detail(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.response(
      await this.service.adminCourse(validateCourseId(id), user),
      req,
    );
  }
  @Get('courses/:id/learner-reviews')
  async reviews(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
  ) {
    return this.response(
      await this.service.reviews(validateCourseId(id), query),
      req,
    );
  }
  @Get('courses/:id/rating')
  async rating(@Param('id') id: string, @Req() req: Request) {
    return this.response(await this.service.rating(validateCourseId(id)), req);
  }
  @Post('courses/:id/learner-reviews')
  @UseGuards(CourseAuthGuard)
  async create(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.response(
      await this.service.writeReview(validateCourseId(id), body, user, false),
      req,
    );
  }
  @Patch('courses/:id/learner-reviews/me')
  @UseGuards(CourseAuthGuard)
  async update(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.response(
      await this.service.writeReview(validateCourseId(id), body, user, true),
      req,
    );
  }
  @Get('courses/:id/learner-reviews/me')
  @UseGuards(CourseAuthGuard)
  async mine(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.response(
      await this.service.myReview(validateCourseId(id), user),
      req,
    );
  }
  @Delete('courses/:id/learner-reviews/me')
  @UseGuards(CourseAuthGuard)
  @HttpCode(204)
  async remove(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    await this.service.deleteReview(validateCourseId(id), user);
  }
}
