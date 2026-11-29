import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import {
  ATTEMPT_GRADED_V2_EVENT,
  ATTEMPT_GRADED_V2_ROUTING_KEY,
  parseContract,
} from '@lms/contracts';
import type {
  AttemptGradedV2Event,
  GradedAssessmentSummary,
  QuestionDeliveryDTO,
} from '@lms/contracts';
import { DataSource } from 'typeorm';
import { OutboxEvent } from '../../infrastructure/outbox/outbox-event.entity';
import { AttemptAnswer } from './entities/attempt-answer.entity';
import { QuizAttempt } from './entities/quiz-attempt.entity';

type Snapshot = QuestionDeliveryDTO & {
  correctChoiceIds: string[];
  skillIds: string[];
};

@Injectable()
export class QuizExpiryWorker
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(QuizExpiryWorker.name);
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      void this.tick();
    }, 1000);
    this.timer.unref();
    void this.tick();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.runOnce();
    } catch (error) {
      this.logger.error(
        'Could not grade expired attempts',
        error instanceof Error ? error.stack : String(error),
      );
    } finally {
      this.busy = false;
    }
  }

  async runOnce(): Promise<number> {
    return this.dataSource.transaction(async (manager) => {
      const attempts = manager.getRepository(QuizAttempt);
      const expired = await attempts
        .createQueryBuilder('attempt')
        .where('attempt.attemptStatus = :status', { status: 'IN_PROGRESS' })
        .andWhere('attempt.expiresAt <= :now', { now: new Date() })
        .orderBy('attempt.expiresAt', 'ASC')
        .limit(25)
        .setLock('pessimistic_write')
        .setOnLocked('skip_locked')
        .getMany();

      for (const attempt of expired) {
        const answers = await manager
          .getRepository(AttemptAnswer)
          .findBy({ attemptId: attempt.id });
        const chosen = new Map(
          answers.map((answer) => [answer.questionId, answer]),
        );
        const skillTotals = new Map<
          string,
          {
            skillId: string;
            score: number;
            maxScore: number;
            questionCount: number;
          }
        >();
        let score = 0;
        let maxScore = 0;
        for (const question of attempt.questionsSnapshot as Snapshot[]) {
          const answer = chosen.get(question.id);
          const correct =
            !!answer &&
            answer.selectedChoiceIds.length ===
              question.correctChoiceIds.length &&
            answer.selectedChoiceIds.every((id) =>
              question.correctChoiceIds.includes(id),
            );
          const awarded = correct ? question.points : 0;
          score += awarded;
          maxScore += question.points;
          if (answer) {
            answer.isCorrect = correct;
            answer.pointsAwarded = String(awarded);
          }
          for (const skillId of question.skillIds) {
            const total = skillTotals.get(skillId) ?? {
              skillId,
              score: 0,
              maxScore: 0,
              questionCount: 0,
            };
            total.score += awarded;
            total.maxScore += question.points;
            total.questionCount += 1;
            skillTotals.set(skillId, total);
          }
        }
        if (answers.length)
          await manager.getRepository(AttemptAnswer).save(answers);
        const gradedAt = new Date();
        const passed =
          maxScore > 0 &&
          (score / maxScore) * 100 >=
            attempt.policySnapshot.passingScorePercent;
        const skillScores = [...skillTotals.values()];
        const eventId = randomUUID();
        const summary: GradedAssessmentSummary = {
          attemptId: attempt.id,
          quizId: attempt.quizId,
          courseId: attempt.courseId,
          userId: attempt.userId,
          assessmentVersion: attempt.assessmentVersion,
          quizType: attempt.policySnapshot.quizType,
          passingScorePercent: attempt.policySnapshot.passingScorePercent,
          score,
          maxScore,
          passed,
          gradedAt: gradedAt.toISOString(),
          skillScores,
        };
        const event: AttemptGradedV2Event = parseContract(
          'AttemptGradedV2Event',
          {
            eventId,
            eventType: ATTEMPT_GRADED_V2_EVENT,
            version: 2,
            occurredAt: gradedAt.toISOString(),
            producer: 'quiz-service',
            correlationId: eventId,
            payload: summary,
          },
        );
        attempt.attemptStatus = 'EXPIRED';
        attempt.gradingStatus = 'GRADED';
        attempt.score = String(score);
        attempt.maxScore = String(maxScore);
        attempt.passed = passed;
        attempt.gradedAt = gradedAt;
        attempt.skillScores = skillScores;
        attempt.progressSyncStatus = 'PENDING';
        attempt.eventId = eventId;
        await attempts.save(attempt);
        const outbox = manager.getRepository(OutboxEvent);
        await outbox.save(
          outbox.create({
            id: eventId,
            aggregateType: 'QuizAttempt',
            aggregateId: attempt.id,
            eventType: ATTEMPT_GRADED_V2_EVENT,
            routingKey: ATTEMPT_GRADED_V2_ROUTING_KEY,
            eventVersion: 2,
            producer: 'quiz-service',
            correlationId: eventId,
            payload: event as unknown as Record<string, unknown>,
            status: 'PENDING',
            retryCount: 0,
            occurredAt: gradedAt,
          }),
        );
      }
      return expired.length;
    });
  }
}
