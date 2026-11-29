import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { QuizAttempt } from './entities/quiz-attempt.entity';
import { gradeAttempt } from './quiz-attempt-grading';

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
      const expired = await manager
        .getRepository(QuizAttempt)
        .createQueryBuilder('attempt')
        .where('attempt.attemptStatus = :status', { status: 'IN_PROGRESS' })
        .andWhere('attempt.expiresAt <= :now', { now: new Date() })
        .orderBy('attempt.expiresAt', 'ASC')
        .limit(25)
        .setLock('pessimistic_write')
        .setOnLocked('skip_locked')
        .getMany();
      for (const attempt of expired)
        await gradeAttempt(manager, attempt, 'EXPIRED', new Date());
      return expired.length;
    });
  }
}
