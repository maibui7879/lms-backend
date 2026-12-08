import { ensureFrozenTables, legacyDispatch } from './frozen-legacy-tables';
import type { MigrationInterface, QueryRunner } from 'typeorm';
export class CourseMigrationDispatch1795132802000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await ensureFrozenTables(runner, [legacyDispatch]);
  }
  async down(runner: QueryRunner): Promise<void> {
    await runner.query('DROP TABLE "course_migration_dispatches"');
  }
}
