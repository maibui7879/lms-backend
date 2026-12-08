import { ensureFrozenTables, legacyOutbox } from './frozen-legacy-tables';
import type { MigrationInterface, QueryRunner } from 'typeorm';

export class EnrollmentOutbox1795132800000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await ensureFrozenTables(queryRunner, [legacyOutbox]);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE "course_event_outbox"');
  }
}
