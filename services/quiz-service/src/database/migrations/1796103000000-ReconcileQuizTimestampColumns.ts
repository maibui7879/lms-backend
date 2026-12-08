import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Repair installations created by the frozen bootstrap without losing timestamps. */
export class ReconcileQuizTimestampColumns1796103000000 implements MigrationInterface {
  name = 'ReconcileQuizTimestampColumns1796103000000';

  async up(runner: QueryRunner): Promise<void> {
    const changes: Array<[string, string, string]> = [];
    for (const table of ['quizzes', 'quiz_questions']) {
      for (const [legacy, current] of [
        ['createdAt', 'created_at'],
        ['updatedAt', 'updated_at'],
      ]) {
        const hasLegacy = await runner.hasColumn(table, legacy);
        const hasCurrent = await runner.hasColumn(table, current);
        if (hasLegacy && hasCurrent)
          throw new Error(
            `Ambiguous Quiz timestamps: ${table} has both ${legacy} and ${current}; back up and reconcile before migrating`,
          );
        if (!hasLegacy && !hasCurrent)
          throw new Error(`Missing Quiz timestamp: ${table}.${current}`);
        if (hasLegacy) changes.push([table, legacy, current]);
      }
    }
    // Preflight all columns before making a change. RENAME preserves values,
    // defaults, constraints and column types; no table or column is dropped.
    for (const [table, legacy, current] of changes)
      await runner.renameColumn(table, legacy, current);
  }

  async down(): Promise<void> {
    throw new Error(
      'Quiz timestamp repair cannot infer the original column layout; restore a reviewed backup instead',
    );
  }
}
