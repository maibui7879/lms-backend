import { Table } from 'typeorm';
import type { QueryRunner } from 'typeorm';
import {
  ensureFrozenTables,
  legacyIncrementalTables,
  legacyOutbox,
  legacyRevisionTables,
  legacyDispatch,
  type FrozenTable,
} from './frozen-legacy-tables';
import { EnrollmentOutbox1795132800000 } from './1795132800000-enrollment-outbox';
import { RevisionMetadataDiscussions1795132801000 } from './1795132801000-revision-metadata-discussions';
import { CourseMigrationDispatch1795132802000 } from './1795132802000-course-migration-dispatch';

function table(spec: FrozenTable) {
  return new Table({
    name: spec.name,
    columns: spec.columns.map(
      ([name, type, isNullable = false, isPrimary = false, length = '']) => ({
        name,
        type,
        isNullable,
        isPrimary,
        length,
      }),
    ),
  });
}
function double(specs: readonly FrozenTable[], existing = true) {
  const tables = existing ? specs.map(table) : [];
  const indexes = new Map<
    string,
    { definition: string; valid: boolean; ready: boolean }
  >();
  const query = jest.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes('pg_get_indexdef'))
      return indexes.has(String(params?.[0]))
        ? [indexes.get(String(params?.[0]))]
        : [];
    const name = sql.match(/CREATE INDEX IF NOT EXISTS "([^"]+)"/)?.[1];
    if (name && !indexes.has(name))
      indexes.set(name, { definition: sql, valid: true, ready: true });
    return [];
  });
  const getTable = jest.fn(async (name: string) =>
    tables.find((t) => t.name === name),
  );
  return { tables, indexes, query, getTable };
}
const writes = (d: ReturnType<typeof double>) =>
  d.query.mock.calls
    .map(([sql]) => sql)
    .filter((sql) => !sql.startsWith('SELECT'));

describe('verified legacy incremental adoption', () => {
  it.each([
    [EnrollmentOutbox1795132800000, [legacyOutbox]],
    [RevisionMetadataDiscussions1795132801000, legacyRevisionTables],
    [CourseMigrationDispatch1795132802000, [legacyDispatch]],
  ] as const)(
    'adopts existing tables and idempotently creates missing owned indexes (%s)',
    async (Migration, specs) => {
      const d = double(specs);
      await new Migration().up(d as unknown as QueryRunner);
      expect(
        writes(d).every((sql) => sql.startsWith('CREATE INDEX IF NOT EXISTS')),
      ).toBe(true);
      expect(writes(d)).toHaveLength(
        specs.reduce((n, s) => n + s.indexes.length, 0),
      );
      const before = writes(d).length;
      await new Migration().up(d as unknown as QueryRunner);
      expect(writes(d)).toHaveLength(before);
      expect(writes(d).join(' ')).not.toMatch(
        /INSERT|UPDATE|DELETE|ALTER|DROP/,
      );
    },
  );
  it('creates fresh frozen tables and verifies every created index', async () => {
    const d = double(legacyIncrementalTables, false);
    await ensureFrozenTables(
      d as unknown as QueryRunner,
      legacyIncrementalTables,
    );
    expect(
      writes(d).filter((sql) => sql.startsWith('CREATE TABLE')),
    ).toHaveLength(6);
    expect(d.indexes.size).toBe(5);
  });
  it.each(['type', 'nullable', 'primary', 'length', 'missing', 'extra'])(
    'rejects incompatible table %s before any writes',
    async (mutation) => {
      const d = double(legacyIncrementalTables);
      const outbox = d.tables.find((t) => t.name === 'course_event_outbox')!;
      const column = outbox.findColumnByName('routingKey')!;
      if (mutation === 'type') column.type = 'text';
      if (mutation === 'nullable') column.isNullable = true;
      if (mutation === 'primary') column.isPrimary = true;
      if (mutation === 'length') column.length = '50';
      if (mutation === 'missing') outbox.columns.pop();
      if (mutation === 'extra') {
        const extra = column.clone();
        extra.name = 'extra';
        outbox.addColumn(extra);
      }
      await expect(
        ensureFrozenTables(
          d as unknown as QueryRunner,
          legacyIncrementalTables,
        ),
      ).rejects.toThrow('incompatible legacy');
      expect(writes(d)).toEqual([]);
    },
  );
  it.each([
    'predicate',
    'order',
    'table',
    'method',
    'unique',
    'expression',
    'invalid',
  ])('rejects incompatible index %s before any writes', async (mutation) => {
    const d = double(legacyRevisionTables);
    const index = legacyRevisionTables[0].indexes[0];
    let definition = index.sql;
    if (mutation === 'predicate') definition += ' WHERE "revisionId" IS NULL';
    if (mutation === 'order') definition = definition.replace(' DESC', ' ASC');
    if (mutation === 'table')
      definition = definition.replace(
        'ON "course_revision_changes"',
        'ON "discussions"',
      );
    if (mutation === 'method') definition = definition.replace('btree', 'hash');
    if (mutation === 'unique')
      definition = definition.replace('CREATE INDEX', 'CREATE UNIQUE INDEX');
    if (mutation === 'expression')
      definition = definition.replace('"revisionId",', '"revisionId"(),');
    d.indexes.set(index.name, {
      definition,
      valid: mutation !== 'invalid',
      ready: true,
    });
    await expect(
      ensureFrozenTables(d as unknown as QueryRunner, legacyRevisionTables),
    ).rejects.toThrow('incompatible Course index');
    expect(writes(d)).toEqual([]);
  });
  it('accepts schema qualification and PostgreSQL predicate parentheses', async () => {
    const d = double([legacyOutbox]);
    const index = legacyOutbox.indexes[0];
    d.indexes.set(index.name, {
      definition: `CREATE INDEX "IDX_course_outbox_pending" ON public.course_event_outbox USING btree ("createdAt") WHERE ("sentAt" IS NULL)`,
      valid: true,
      ready: true,
    });
    await ensureFrozenTables(d as unknown as QueryRunner, [legacyOutbox]);
    expect(writes(d)).toEqual([]);
  });
  it('verifies index existence after IF NOT EXISTS rather than silently accepting a conflict', async () => {
    const d = double([legacyOutbox]);
    d.query.mockImplementation(async () => []);
    await expect(
      ensureFrozenTables(d as unknown as QueryRunner, [legacyOutbox]),
    ).rejects.toThrow('creation could not be verified');
  });
});
