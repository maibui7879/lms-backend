import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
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
  CourseQuery,
  CourseData,
  PublicCourseDetail,
  CourseLearnerData,
  CreateCourseRequest,
  PageData,
  PageQuery,
  InstructorCourseQuery,
  UpdateCourseRequest,
  VersionRequest,
} from '@lms/contracts';
import type { Request } from 'express';
import { instructorDisplayName } from '../../common/instructor-display-name';
import { CoursesService } from './courses.service';
import { CourseOwnerGuard } from './course-owner.guard';
import { CreateCoursePipe } from './dto/create-course.dto';
import {
  CourseQueryPipe,
  InstructorCourseQueryPipe,
  UpdateCoursePipe,
  VersionRequestPipe,
  validateCourseId,
} from './dto/course-request.pipe';

@Controller('api/v1/courses')
export class CoursesController {
  constructor(private readonly courses: CoursesService) {}
  @Post()
  @UseGuards(CourseAuthGuard)
  async create(
    @Body(CreateCoursePipe) body: CreateCourseRequest,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<CourseData>> {
    return {
      data: await this.courses.create(body, user),
      meta: { requestId: String(request.headers['x-request-id']) },
    };
  }

  @Get()
  async list(
    @Query(new CourseQueryPipe()) query: CourseQuery,
    @Req() request: Request,
  ): Promise<ApiResponse<PageData<CourseData>>> {
    return {
      data: await this.courses.list(query),
      meta: { requestId: String(request.headers['x-request-id']) },
    };
  }

  @Get(':id/outline')
  @UseGuards(CourseAuthGuard)
  async outline(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
    @Query('summary') summary?: string,
  ) {
    const courseId = validateCourseId(id);
    return {
      data:
        summary === 'true'
          ? await this.courses.outlineSummary(courseId, user)
          : await this.courses.outline(courseId, user),
      meta: { requestId: String(request.headers['x-request-id']) },
    };
  }

  @Get(':id/learners')
  @UseGuards(CourseAuthGuard)
  async learners(
    @Param('id') id: string,
    @Query(new CourseQueryPipe()) query: PageQuery,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<PageData<CourseLearnerData>>> {
    return {
      data: await this.courses.listLearners(validateCourseId(id), query, user),
      meta: { requestId: String(request.headers['x-request-id']) },
    };
  }

  @Get(':id')
  async get(
    @Param('id') id: string,
    @Req() request: Request,
    @Query('includeInstructor') includeInstructor?: string,
  ): Promise<ApiResponse<PublicCourseDetail>> {
    const course = await this.courses.get(validateCourseId(id));
    return {
      data:
        includeInstructor === 'true'
          ? {
              ...course,
              instructorDisplayName: await instructorDisplayName(
                course.instructorId,
              ),
            }
          : course,
      meta: { requestId: String(request.headers['x-request-id']) },
    };
  }

  @Patch(':id')
  @UseGuards(CourseAuthGuard, CourseOwnerGuard)
  async update(
    @Param('id') id: string,
    @Body(new UpdateCoursePipe()) body: UpdateCourseRequest,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<CourseData>> {
    return {
      data: await this.courses.update(validateCourseId(id), body, user),
      meta: { requestId: String(request.headers['x-request-id']) },
    };
  }

  @Delete(':id')
  @UseGuards(CourseAuthGuard, CourseOwnerGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @Param('id') id: string,
    @Body(new VersionRequestPipe()) body: VersionRequest,
    @CurrentUser() user: AuthUser,
  ): Promise<void> {
    await this.courses.remove(validateCourseId(id), body, user);
  }
}

@Controller('api/v1/admin/enrollment-statistics')
@UseGuards(CourseAuthGuard)
export class EnrollmentStatisticsController {
  constructor(private readonly courses: CoursesService) {}

  @Get()
  async list(
    @Query(new CourseQueryPipe()) query: PageQuery,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ) {
    return {
      data: await this.courses.enrollmentStatistics(query, user),
      meta: { requestId: String(request.headers['x-request-id']) },
    };
  }
}

@Controller('api/v1/instructor')
export class InstructorCoursesController {
  constructor(private readonly courses: CoursesService) {}

  @Get('quiz-locations')
  @UseGuards(CourseAuthGuard)
  async quizLocations(
    @Query('refs') refs: string,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ) {
    return {
      data: await this.courses.quizLocations(refs, user),
      meta: { requestId: String(request.headers['x-request-id']) },
    };
  }

  @Get('courses/:id')
  @UseGuards(CourseAuthGuard)
  async get(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
    @Query('editor') editor?: string,
    @Query('revisionId') revisionId?: string,
  ) {
    return {
      data:
        editor === 'true'
          ? await this.courses.editor(
              validateCourseId(id),
              user,
              revisionId === undefined
                ? undefined
                : validateCourseId(revisionId),
            )
          : await this.courses.getInstructorCourse(validateCourseId(id), user),
      meta: { requestId: String(request.headers['x-request-id']) },
    };
  }

  @Get('courses')
  @UseGuards(CourseAuthGuard)
  async list(
    @Query(new InstructorCourseQueryPipe()) query: InstructorCourseQuery,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<PageData<CourseData>>> {
    return {
      data: await this.courses.listInstructorCourses(query, user),
      meta: { requestId: String(request.headers['x-request-id']) },
    };
  }

  @Get('course-work')
  @UseGuards(CourseAuthGuard)
  async listCourseWork(
    @Query(new InstructorCourseQueryPipe()) query: InstructorCourseQuery,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ) {
    return {
      data: await this.courses.listInstructorCourseWork(query, user),
      meta: { requestId: String(request.headers['x-request-id']) },
    };
  }
}
