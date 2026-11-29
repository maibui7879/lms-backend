import { Module } from '@nestjs/common';
import { QuizAuthModule } from '../../common/auth/quiz-auth.module';
import { CourseClient } from '../../integrations/course.client';
import { QuizStatisticController } from './quiz-statistic.controller';
import { QuizStatisticInternalController } from './quiz-statistic-internal.controller';
import { QuizStatisticService } from './quiz-statistic.service';

@Module({
  imports: [QuizAuthModule],
  controllers: [QuizStatisticController, QuizStatisticInternalController],
  providers: [QuizStatisticService, CourseClient],
})
export class QuizStatisticModule {}
