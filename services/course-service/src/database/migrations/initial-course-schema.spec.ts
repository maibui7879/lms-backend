import { DataSource, Table, TableColumn } from 'typeorm';
import type { DataSourceOptions, QueryRunner } from 'typeorm';
import { InitialCourseSchema1795132799000 } from './1795132799000-initial-course-schema';
import { databaseOptions } from '../../config';
import { legacyIncrementalTables, legacyOutbox } from './frozen-legacy-tables';

const options = () =>
  databaseOptions({
    NODE_ENV: 'test',
    DB_SYNC: 'false',
    DATABASE_URL: 'postgres://test:test@localhost/course_test',
  });

function runner(tables: Table[] = [], applied: string[] = []) {
  const indexes = new Map<string, string>();
  const query = jest.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes('information_schema.tables'))
      return tables.map((t) => ({ name: t.name, kind: 'BASE TABLE' }));
    if (sql.startsWith('SELECT name')) return applied.map((name) => ({ name }));
    if (sql.includes('pg_get_indexdef')) {
      const name = String(params?.[0]);
      return indexes.has(name)
        ? [{ definition: indexes.get(name), valid: true, ready: true }]
        : [];
    }
    const index = sql.match(/CREATE INDEX IF NOT EXISTS "([^"]+)"/);
    if (index) indexes.set(index[1], sql);
    return [];
  });
  const getTables = jest.fn(async () => tables);
  const getTable = jest.fn(async (name: string) =>
    tables.find((t) => t.name === name),
  );
  return { query, getTables, getTable };
}
const writes = (query: ReturnType<typeof runner>['query']) =>
  query.mock.calls
    .map(([sql]) => sql)
    .filter((sql) => !sql.startsWith('SELECT'));

// Parse frozen DDL in tests only. Production migration never imports entities or
// invokes a schema builder. This also models Postgres introspection of UUID defaults.
function parseTables(statements: string[]): Table[] {
  return statements.flatMap((sql) => {
    const match = sql.trim().match(/^CREATE TABLE "?(\w+)"?\s*\(([\s\S]*)\)$/);
    if (!match) return [];
    let depth = 0;
    const segments: string[] = [];
    let segment = '';
    for (const char of match[2]) {
      if (char === '(') depth++;
      if (char === ')') depth--;
      if (char === ',' && depth === 0) {
        segments.push(segment.trim());
        segment = '';
      } else segment += char;
    }
    segments.push(segment.trim());
    const composite = match[2].match(/PRIMARY KEY\s*\(([^)]+)\)/)?.[1] ?? '';
    return [
      new Table({
        name: match[1],
        columns: segments.flatMap((part) => {
          const column = part.match(
            /^"?(\w+)"?\s+(uuid|varchar(?:\((\d+)\))?|integer|jsonb|boolean|text|timestamptz)(?=\s|$)/i,
          );
          if (!column) return [];
          const primary =
            part.includes('PRIMARY KEY') ||
            composite.includes(`"${column[1]}"`);
          const generated = part.includes('gen_random_uuid()');
          return [
            {
              name: column[1],
              type: column[2].startsWith('varchar')
                ? 'character varying'
                : column[2] === 'timestamptz'
                  ? 'timestamp with time zone'
                  : column[2],
              length: column[3] ?? '',
              isNullable: !primary && !part.includes('NOT NULL'),
              isPrimary: primary,
              isGenerated: generated,
              ...(generated ? { generationStrategy: 'uuid' as const } : {}),
              default: generated
                ? undefined
                : part.match(/DEFAULT\s+([\s\S]*?)(?:\s+CHECK|$)/)?.[1],
            },
          ];
        }),
      }),
    ];
  });
}

async function fresh() {
  const double = runner();
  await new InitialCourseSchema1795132799000().up(
    double as unknown as QueryRunner,
  );
  return {
    double,
    sql: writes(double.query),
    tables: parseTables(writes(double.query)),
  };
}

describe('initial Course migration (no database)', () => {
  it('creates all eight frozen base tables on an empty schema', async () => {
    const { sql, tables } = await fresh();
    expect(tables.map((t) => t.name)).toEqual([
      'courses',
      'chapters',
      'lessons',
      'learning_items',
      'enrollments',
      'course_revisions',
      'course_reviews',
      'course_completion_policies',
    ]);
    expect(sql).toHaveLength(8);
    expect(sql.join('\n')).not.toMatch(/ALTER|INSERT|UPDATE|DELETE/);
    expect(sql.join('\n')).not.toContain('moderationStatus');
    expect(sql.join('\n')).not.toContain('bodyFormat');
    expect(sql.join('\n')).not.toContain('metadata jsonb');
    expect(
      tables
        .find((t) => t.name === 'course_completion_policies')!
        .primaryColumns.map((c) => c.name),
    ).toEqual(['courseId', 'contentVersion']);
  });
  it('handles a freshly created empty migration ledger', async () => {
    const double = runner([new Table({ name: 'migrations' })]);
    await new InitialCourseSchema1795132799000().up(
      double as unknown as QueryRunner,
    );
    expect(writes(double.query)).toHaveLength(8);
  });
  it('ignores unrelated tables and foreign migration history in a shared database', async () => {
    const empty = runner(
      [new Table({ name: 'migrations' }), new Table({ name: 'users' })],
      ['InitIdentitySchema1794770872799'],
    );
    await new InitialCourseSchema1795132799000().up(
      empty as unknown as QueryRunner,
    );
    expect(writes(empty.query)).toHaveLength(8);
    expect(empty.getTables).toHaveBeenCalledWith(['migrations']);

    const { tables } = await fresh();
    const existing = runner([...tables, new Table({ name: 'users' })]);
    await new InitialCourseSchema1795132799000().up(
      existing as unknown as QueryRunner,
    );
    expect(writes(existing.query)).toEqual([]);
    expect(existing.getTables).toHaveBeenCalledWith(
      tables.map((table) => table.name),
    );
  });
  it('adopts a complete legacy base without writes or dropping data', async () => {
    const { tables } = await fresh();
    const double = runner(tables);
    await new InitialCourseSchema1795132799000().up(
      double as unknown as QueryRunner,
    );
    expect(writes(double.query)).toEqual([]);
    expect(double.getTables).toHaveBeenCalledWith(tables.map((t) => t.name));
  });
  it.each([
    'missing table',
    'missing column',
    'wrong type',
    'wrong nullability',
    'wrong primary',
    'wrong length',
    'missing default',
    'unknown column',
  ])('rejects %s before any writes', async (mutation) => {
    const { tables } = await fresh();
    const courses = tables[0];
    if (mutation === 'missing table') tables.pop();
    if (mutation === 'missing column') courses.columns.pop();
    if (mutation === 'wrong type')
      courses.findColumnByName('title')!.type = 'text';
    if (mutation === 'wrong nullability')
      courses.findColumnByName('description')!.isNullable = true;
    if (mutation === 'wrong primary')
      courses.findColumnByName('id')!.isPrimary = false;
    if (mutation === 'wrong length')
      courses.findColumnByName('title')!.length = '100';
    if (mutation === 'missing default')
      courses.findColumnByName('version')!.default = undefined;
    if (mutation === 'unknown column')
      courses.addColumn(courses.findColumnByName('title')!.clone());
    if (mutation === 'unknown column')
      courses.columns[courses.columns.length - 1].name = 'unknown';
    const double = runner(tables);
    await expect(
      new InitialCourseSchema1795132799000().up(
        double as unknown as QueryRunner,
      ),
    ).rejects.toThrow('partial or unknown');
    expect(writes(double.query)).toEqual([]);
  });
  it('rejects migration history without its schema and unrecorded incremental tables', async () => {
    const double = runner(
      [new Table({ name: 'migrations' })],
      ['EnrollmentOutbox1795132800000'],
    );
    await expect(
      new InitialCourseSchema1795132799000().up(
        double as unknown as QueryRunner,
      ),
    ).rejects.toThrow('without base tables');
    const { tables } = await fresh();
    tables.push(new Table({ name: 'course_event_outbox' }));
    const other = runner(tables);
    await expect(
      new InitialCourseSchema1795132799000().up(
        other as unknown as QueryRunner,
      ),
    ).rejects.toThrow('incompatible legacy');
    expect(writes(other.query)).toEqual([]);
  });
  it('adopts complete base with recorded outbox and rejects a missing recorded table', async () => {
    const { tables } = await fresh();
    tables.push(
      new Table({ name: 'migrations' }),
      ...parseTables([legacyOutbox.sql]),
    );
    const double = runner(tables, ['EnrollmentOutbox1795132800000']);
    await new InitialCourseSchema1795132799000().up(
      double as unknown as QueryRunner,
    );
    expect(writes(double.query)).toEqual([]);
    tables.pop();
    await expect(
      new InitialCourseSchema1795132799000().up(
        runner(tables, [
          'EnrollmentOutbox1795132800000',
        ]) as unknown as QueryRunner,
      ),
    ).rejects.toThrow('missing migrated table');
  });
  it('does not offer a destructive rollback for an adopted schema', async () => {
    expect(() => new InitialCourseSchema1795132799000().down()).toThrow(
      'restore a backup',
    );
  });
  it('adopts the preflight legacy tables with only authoring recorded, without DDL or ledger changes', async () => {
    const { tables } = await fresh();
    tables.push(
      new Table({ name: 'migrations' }),
      ...parseTables(legacyIncrementalTables.map((t) => t.sql)),
    );
    tables[0].addColumn(
      new TableColumn({
        name: 'metadata',
        type: 'jsonb',
        default: "'{}'::jsonb",
      }),
    );
    const items = tables.find((t) => t.name === 'learning_items')!;
    items.addColumn(
      new TableColumn({
        name: 'bodyFormat',
        type: 'varchar',
        length: '20',
        default: "'PLAIN_TEXT'",
      }),
    );
    items.addColumn(
      new TableColumn({
        name: 'attachments',
        type: 'jsonb',
        default: "'[]'::jsonb",
      }),
    );
    const double = runner(tables, ['CourseAuthoring1795132803000']);
    await new InitialCourseSchema1795132799000().up(
      double as unknown as QueryRunner,
    );
    expect(writes(double.query)).toEqual([]);
    tables
      .find((t) => t.name === 'discussions')!
      .findColumnByName('authorId')!.type = 'text';
    await expect(
      new InitialCourseSchema1795132799000().up(
        double as unknown as QueryRunner,
      ),
    ).rejects.toThrow('discussions.authorId');
    expect(writes(double.query)).toEqual([]);
  });
  it('accepts known legacy alignment fields without rewriting existing values', async () => {
    const { tables } = await fresh();
    tables[0].addColumn(
      new TableColumn({
        name: 'initialPublishedContentVersion',
        type: 'integer',
        isNullable: true,
      }),
    );
    tables
      .find((t) => t.name === 'chapters')!
      .addColumn(
        new TableColumn({
          name: 'endSectionQuiz',
          type: 'jsonb',
          isNullable: true,
        }),
      );
    const double = runner(tables);
    await new InitialCourseSchema1795132799000().up(
      double as unknown as QueryRunner,
    );
    expect(writes(double.query)).toEqual([]);
  });
  it('requires recorded authoring columns and rejects unrecorded schema advances', async () => {
    const { tables } = await fresh();
    tables.push(new Table({ name: 'migrations' }));
    const double = runner(tables, ['CourseAuthoring1795132803000']);
    await expect(
      new InitialCourseSchema1795132799000().up(
        double as unknown as QueryRunner,
      ),
    ).rejects.toThrow('courses.metadata');
    tables[0].addColumn(
      new TableColumn({
        name: 'metadata',
        type: 'jsonb',
        default: "'{}'::jsonb",
      }),
    );
    const items = tables.find((t) => t.name === 'learning_items')!;
    items.addColumn(
      new TableColumn({
        name: 'bodyFormat',
        type: 'character varying',
        length: '20',
        default: "'PLAIN_TEXT'::character varying",
      }),
    );
    items.addColumn(
      new TableColumn({
        name: 'attachments',
        type: 'jsonb',
        default: "'[]'::jsonb",
      }),
    );
    await new InitialCourseSchema1795132799000().up(
      double as unknown as QueryRunner,
    );
    expect(writes(double.query)).toEqual([]);
    await expect(
      new InitialCourseSchema1795132799000().up(
        runner(tables) as unknown as QueryRunner,
      ),
    ).rejects.toThrow('courses.metadata');
  });
  it('registers before every incremental migration and covers all current entity columns after the whole chain', async () => {
    class MetadataOnlySource extends DataSource {
      async metadataOnly() {
        await this.buildMetadatas();
      }
    }
    const source = new MetadataOnlySource(options() as DataSourceOptions);
    await source.metadataOnly();
    const migrations = options().migrations as Array<
      new () => { up(runner: QueryRunner): Promise<void> }
    >;
    expect(migrations[0]).toBe(InitialCourseSchema1795132799000);
    const double = runner();
    for (const Migration of migrations)
      await new Migration().up(double as unknown as QueryRunner);
    const statements = writes(double.query);
    const tableColumns = new Map(
      parseTables(statements).map((t) => [
        t.name,
        new Set(t.columns.map((c) => c.name)),
      ]),
    );
    for (const sql of statements) {
      const target = sql.match(/^ALTER TABLE "?(\w+)"?/);
      if (!target) continue;
      for (const column of sql.matchAll(
        /ADD COLUMN(?: IF NOT EXISTS)? "?(\w+)"?/g,
      ))
        tableColumns.get(target[1])!.add(column[1]);
    }
    for (const metadata of source.entityMetadatas) {
      expect(tableColumns.has(metadata.tableName)).toBe(true);
      for (const column of metadata.columns)
        expect({
          table: metadata.tableName,
          column: column.databaseName,
          present: tableColumns
            .get(metadata.tableName)!
            .has(column.databaseName),
        }).toMatchObject({ present: true });
    }
    expect(source.isInitialized).toBe(false);
  });
});
