import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddQuizAuthoringRevision1796000000000 implements MigrationInterface {
  name = 'AddQuizAuthoringRevision1796000000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'ALTER TABLE "quizzes" ADD COLUMN "revision_id" uuid NULL',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE "quizzes" DROP COLUMN "revision_id"');
  }
}
