import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { QuizAuthModule } from '../../common/auth/quiz-auth.module';
import { CourseClient } from '../../integrations/course.client';
import { LearningClient } from '../../integrations/learning.client';
import { IdempotencyKey } from '../../infrastructure/idempotency/idempotency-key.entity';
import { OutboxEvent } from '../../infrastructure/outbox/outbox-event.entity';
import { QuizOutboxPublisher } from '../../infrastructure/outbox/quiz-outbox.publisher';
import { Quiz } from '../quiz/entities/quiz.entity';
import { QuizQuestion } from '../quiz-question/entities/quiz-question.entity';
import { AttemptAnswer } from './entities/attempt-answer.entity';
import { QuizAttempt } from './entities/quiz-attempt.entity';
import { QuizAttemptController } from './quiz-attempt.controller';
import { QuizAnswerController } from './quiz-answer.controller';
import { QuizAttemptService } from './quiz-attempt.service';
import { QuizExpiryWorker } from './quiz-expiry.worker';
import { QuizInternalController } from './quiz-internal.controller';
import { QuizInternalService } from './quiz-internal.service';

@Module({
  imports: [
    QuizAuthModule,
    TypeOrmModule.forFeature([
      Quiz,
      QuizQuestion,
      QuizAttempt,
      AttemptAnswer,
      OutboxEvent,
      IdempotencyKey,
    ]),
  ],
  controllers: [
    QuizAttemptController,
    QuizAnswerController,
    QuizInternalController,
  ],
  providers: [
    QuizAttemptService,
    QuizExpiryWorker,
    QuizOutboxPublisher,
    QuizInternalService,
    CourseClient,
    LearningClient,
  ],
})
export class QuizAttemptModule {}
