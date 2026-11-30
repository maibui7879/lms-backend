import {
  Body,
  Controller,
  Get,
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
import { CourseReportsService } from './course-reports.service';

@Controller('api/v1')
@UseGuards(CourseAuthGuard)
export class CourseReportsController {
  constructor(private readonly reports: CourseReportsService) {}
  private response<T>(data: T, req: Request) {
    return { data, meta: { requestId: String(req.headers['x-request-id']) } };
  }
  @Post('courses/:id/reports')
  async create(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.response(
      await this.reports.create(validateCourseId(id), body, user),
      req,
    );
  }
  @Get('reports/me')
  async mine(
    @Query() query: Record<string, unknown>,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.response(await this.reports.mine(query, user), req);
  }
  @Get('admin/course-reports')
  async list(
    @Query() query: Record<string, unknown>,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.response(await this.reports.list(query, user), req);
  }
  @Get('admin/course-reports/:id')
  async detail(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.response(
      await this.reports.detail(validateCourseId(id), user),
      req,
    );
  }
  @Patch('admin/course-reports/:id')
  async update(
    @Param('id') id: string,
    @Body() body: unknown,
    @CurrentUser() user: AuthUser,
    @Req() req: Request,
  ) {
    return this.response(
      await this.reports.update(validateCourseId(id), body, user),
      req,
    );
  }
}
