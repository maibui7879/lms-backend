import {
  ensureFrozenTables,
  legacyRevisionTables,
} from './frozen-legacy-tables';
import type { MigrationInterface, QueryRunner } from 'typeorm';

export class RevisionMetadataDiscussions1795132801000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    await ensureFrozenTables(runner, legacyRevisionTables);
  }
  async down(runner: QueryRunner): Promise<void> {
    for (const table of [
      'discussions',
      'course_patch_notice_reads',
      'course_patch_notices',
      'course_revision_changes',
    ]) {
      await runner.query(`DROP TABLE "${table}"`);
    }
  }
}
