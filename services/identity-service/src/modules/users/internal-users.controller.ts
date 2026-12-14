import {
  BadRequestException,
  Body,
  HttpCode,
  Post,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import type { LearnerNamesRequest } from '@lms/contracts';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  InternalApiGuard,
  InternalScope,
} from '../../common/auth/internal-api.guard';
import { UsersService } from './users.service';

@ApiTags('Internal - Service Integration')
@ApiBearerAuth()
@UseGuards(InternalApiGuard)
@Controller('api/v1/internal/users')
export class InternalUsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get('notification-administrators')
  @InternalScope('getNotificationAdministrators')
  @ApiOperation({ summary: 'Get active administrator IDs for notifications' })
  async getNotificationAdministrators() {
    return this.usersService.getNotificationAdministrators();
  }

  @Post('learner-names')
  @HttpCode(200)
  @InternalScope('getLearnerNames')
  getLearnerNames(@Body() body: LearnerNamesRequest) {
    const ids = body?.userIds;
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 100 ||
      !ids.every((id) => isUUID(id))
    )
      throw new BadRequestException('Expected 1–100 learner UUIDs');
    return this.usersService.getLearnerNames(ids);
  }

  @Get(':id')
  @InternalScope('getUserSummary')
  @ApiOperation({ summary: 'Get minimal user summary for internal services' })
  async getUserSummary(@Param('id', ParseUUIDPipe) id: string) {
    return this.usersService.getInternalUserSummary(id);
  }

  @Get(':id/access')
  @InternalScope('getUserAccess')
  @ApiOperation({
    summary: 'Check user active/role access status for Gateway/services',
  })
  async getUserAccess(@Param('id', ParseUUIDPipe) id: string) {
    return this.usersService.getInternalUserAccessStatus(id);
  }
}
