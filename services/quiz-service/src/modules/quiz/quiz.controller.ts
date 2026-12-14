import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '@lms/auth';
import type { AuthenticatedRequest } from '@lms/auth';
import type {
  ApiResponse,
  AuthUser,
  CreateQuizRequest,
  InstructorQuizListItemData,
  InstructorQuizQuery,
  PageData,
  QuizData,
  UpdateQuizRequest,
  VersionRequest,
} from '@lms/contracts';
import type { Request } from 'express';
import { apiResponse } from '../../common/api-response';
import { QuizAuthGuard } from '../../common/auth/quiz-auth.guard';
import {
  ArchiveQuizPipe,
  CreateQuizPipe,
  DeleteQuizPipe,
  PublishQuizPipe,
  UpdateQuizPipe,
} from './dto/create-quiz.dto';
import { InstructorQuizQueryPipe } from './dto/instructor-quiz-query.pipe';
import { QuizService } from './quiz.service';

@Controller('api/v1/quizzes')
@UseGuards(QuizAuthGuard)
export class QuizController {
  constructor(private readonly quizService: QuizService) {}

  @Get('mine')
  async listMine(
    @Query(InstructorQuizQueryPipe) query: InstructorQuizQuery,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<PageData<InstructorQuizListItemData>>> {
    const requestId = String(request.headers['x-request-id']);
    const context = {
      authorization: request.headers.authorization,
      mockUser:
        typeof request.headers['x-mock-user'] === 'string'
          ? request.headers['x-mock-user']
          : undefined,
      requestId,
    };
    return apiResponse(
      await this.quizService.listMine(query, user, context),
      requestId,
    );
  }

  @Post(':id/archive')
  @HttpCode(HttpStatus.OK)
  async archive(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(ArchiveQuizPipe) body: VersionRequest,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<QuizData>> {
    const context = {
      authorization: request.headers.authorization,
      mockUser:
        typeof request.headers['x-mock-user'] === 'string'
          ? request.headers['x-mock-user']
          : undefined,
      requestId: String(request.headers['x-request-id']),
    };
    return apiResponse(
      await this.quizService.archive(id.toLowerCase(), body, user, context),
      context.requestId,
    );
  }

  @Get(':id')
  async get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
    @Query('editor') editor?: string,
  ) {
    const context = {
      authorization: request.headers.authorization,
      mockUser:
        typeof request.headers['x-mock-user'] === 'string'
          ? request.headers['x-mock-user']
          : undefined,
      requestId: String(request.headers['x-request-id']),
    };
    if (editor === 'true')
      return apiResponse(
        await this.quizService.editor(id, user, context),
        context.requestId,
      );
    return apiResponse(
      await this.quizService.get(id, user, context),
      context.requestId,
    );
  }

  @Post(':id/publish')
  @HttpCode(HttpStatus.OK)
  async publish(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(PublishQuizPipe) body: VersionRequest,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<QuizData>> {
    const context = {
      authorization: request.headers.authorization,
      mockUser:
        typeof request.headers['x-mock-user'] === 'string'
          ? request.headers['x-mock-user']
          : undefined,
      requestId: String(request.headers['x-request-id']),
    };
    return apiResponse(
      await this.quizService.publish(id, body, user, context),
      context.requestId,
    );
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(DeleteQuizPipe) body: VersionRequest,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<void> {
    await this.quizService.remove(id, body, user, {
      authorization: request.headers.authorization,
      mockUser:
        typeof request.headers['x-mock-user'] === 'string'
          ? request.headers['x-mock-user']
          : undefined,
      requestId: String(request.headers['x-request-id']),
    });
  }

  @Patch(':id')
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(UpdateQuizPipe) body: UpdateQuizRequest,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<QuizData>> {
    const authRequest = request as Request & AuthenticatedRequest;
    const data = await this.quizService.update(id, body, user, {
      authorization:
        typeof authRequest.headers.authorization === 'string'
          ? authRequest.headers.authorization
          : undefined,
      mockUser:
        typeof authRequest.headers['x-mock-user'] === 'string'
          ? authRequest.headers['x-mock-user']
          : undefined,
      requestId: String(authRequest.headers['x-request-id']),
    });
    return apiResponse(data, String(authRequest.headers['x-request-id']));
  }

  @Post()
  async create(
    @Body(CreateQuizPipe) body: CreateQuizRequest,
    @CurrentUser() user: AuthUser,
    @Req() request: Request,
  ): Promise<ApiResponse<QuizData>> {
    const authRequest = request as Request & AuthenticatedRequest;
    const data: QuizData = await this.quizService.create(body, user, {
      authorization:
        typeof authRequest.headers.authorization === 'string'
          ? authRequest.headers.authorization
          : undefined,
      mockUser:
        typeof authRequest.headers['x-mock-user'] === 'string'
          ? authRequest.headers['x-mock-user']
          : undefined,
      requestId: String(authRequest.headers['x-request-id']),
    });

    return apiResponse(data, String(authRequest.headers['x-request-id']));
  }
}
