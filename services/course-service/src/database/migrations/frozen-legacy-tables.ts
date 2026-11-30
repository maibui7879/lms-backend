import type { QueryRunner, Table } from 'typeorm';

type Column = readonly [
  name: string,
  type: string,
  nullable?: boolean,
  primary?: boolean,
  length?: string,
];
type OwnedIndex = { name: string; sql: string };
export type FrozenTable = {
  name: string;
  columns: readonly Column[];
  sql: string;
  indexes: readonly OwnedIndex[];
};
const id = ['id', 'uuid', false, true] as const;
const created = ['createdAt', 'timestamp with time zone'] as const;

// Frozen migration definitions, independent of current runtime entity metadata.
export const legacyOutbox: FrozenTable = {
  name: 'course_event_outbox',
  columns: [
    id,
    ['routingKey', 'character varying', false, false, '100'],
    ['event', 'jsonb'],
    created,
    ['sentAt', 'timestamp with time zone', true],
  ],
  sql: `CREATE TABLE "course_event_outbox" (
    "id" uuid PRIMARY KEY, "routingKey" varchar(100) NOT NULL, "event" jsonb NOT NULL,
    "createdAt" timestamptz NOT NULL, "sentAt" timestamptz NULL
  )`,
  indexes: [
    {
      name: 'IDX_course_outbox_pending',
      sql: `CREATE INDEX IF NOT EXISTS "IDX_course_outbox_pending" ON "course_event_outbox" USING btree ("createdAt") WHERE "sentAt" IS NULL`,
    },
  ],
};
export const legacyRevisionTables: readonly FrozenTable[] = [
  {
    name: 'course_revision_changes',
    columns: [
      id,
      ['revisionId', 'uuid'],
      ['entityType', 'character varying'],
      ['entityId', 'uuid'],
      ['changeType', 'character varying'],
      ['oldVersion', 'integer', true],
      ['newVersion', 'integer', true],
      ['isCritical', 'boolean'],
      ['summary', 'text'],
      created,
    ],
    sql: `CREATE TABLE "course_revision_changes" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(), "revisionId" uuid NOT NULL,
      "entityType" varchar NOT NULL, "entityId" uuid NOT NULL, "changeType" varchar NOT NULL,
      "oldVersion" integer NULL, "newVersion" integer NULL, "isCritical" boolean NOT NULL,
      "summary" text NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT now()
    )`,
    indexes: [
      {
        name: 'IDX_revision_changes_revision',
        sql: `CREATE INDEX IF NOT EXISTS "IDX_revision_changes_revision" ON "course_revision_changes" USING btree ("revisionId", "createdAt" DESC, "id")`,
      },
    ],
  },
  {
    name: 'course_patch_notices',
    columns: [
      id,
      ['courseId', 'uuid'],
      ['revisionId', 'uuid'],
      ['severity', 'character varying'],
      ['title', 'text'],
      ['message', 'text'],
      ['requiresAction', 'boolean'],
      ['publishedAt', 'timestamp with time zone'],
    ],
    sql: `CREATE TABLE "course_patch_notices" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(), "courseId" uuid NOT NULL, "revisionId" uuid NOT NULL,
      "severity" varchar NOT NULL, "title" text NOT NULL, "message" text NOT NULL,
      "requiresAction" boolean NOT NULL, "publishedAt" timestamptz NOT NULL
    )`,
    indexes: [
      {
        name: 'IDX_patch_notices_course',
        sql: `CREATE INDEX IF NOT EXISTS "IDX_patch_notices_course" ON "course_patch_notices" USING btree ("courseId", "publishedAt" DESC, "id")`,
      },
    ],
  },
  {
    name: 'course_patch_notice_reads',
    columns: [
      ['noticeId', 'uuid', false, true],
      ['userId', 'uuid', false, true],
      ['readAt', 'timestamp with time zone'],
    ],
    sql: `CREATE TABLE "course_patch_notice_reads" (
      "noticeId" uuid NOT NULL, "userId" uuid NOT NULL, "readAt" timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY ("noticeId", "userId")
    )`,
    indexes: [],
  },
  {
    name: 'discussions',
    columns: [
      id,
      ['courseId', 'uuid'],
      ['lessonId', 'uuid', true],
      ['parentId', 'uuid', true],
      ['authorId', 'uuid'],
      ['body', 'text'],
      ['pinned', 'boolean'],
      ['version', 'integer'],
      created,
      ['updatedAt', 'timestamp with time zone'],
    ],
    sql: `CREATE TABLE "discussions" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(), "courseId" uuid NOT NULL,
      "lessonId" uuid NULL, "parentId" uuid NULL, "authorId" uuid NOT NULL,
      "body" text NOT NULL, "pinned" boolean NOT NULL DEFAULT false, "version" integer NOT NULL DEFAULT 1,
      "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now()
    )`,
    indexes: [
      {
        name: 'IDX_discussions_course',
        sql: `CREATE INDEX IF NOT EXISTS "IDX_discussions_course" ON "discussions" USING btree ("courseId", "createdAt" DESC, "id")`,
      },
      {
        name: 'IDX_discussions_parent',
        sql: `CREATE INDEX IF NOT EXISTS "IDX_discussions_parent" ON "discussions" USING btree ("parentId")`,
      },
    ],
  },
];
export const legacyDispatch: FrozenTable = {
  name: 'course_migration_dispatches',
  columns: [
    ['revisionId', 'uuid', false, true],
    ['courseId', 'uuid'],
    ['request', 'jsonb'],
    ['sentAt', 'timestamp with time zone', true],
  ],
  sql: `CREATE TABLE "course_migration_dispatches" (
    "revisionId" uuid PRIMARY KEY, "courseId" uuid NOT NULL,
    request jsonb NOT NULL, "sentAt" timestamptz NULL)`,
  indexes: [],
};
export const legacyIncrementalTables = [
  legacyOutbox,
  ...legacyRevisionTables,
  legacyDispatch,
];

export function validateFrozenTable(table: Table, spec: FrozenTable): void {
  const fail = (column: string): never => {
    throw new Error(
      `Cannot adopt incompatible legacy Course table ${spec.name}.${column}`,
    );
  };
  for (const [
    name,
    type,
    nullable = false,
    primary = false,
    length,
  ] of spec.columns) {
    const column = table.columns.find((c) => c.name === name);
    const aliases: Record<string, string> = {
      varchar: 'character varying',
      int4: 'integer',
      timestamptz: 'timestamp with time zone',
    };
    if (
      !column ||
      (aliases[column.type] ?? column.type) !== type ||
      column.isNullable !== nullable ||
      column.isPrimary !== primary ||
      (type === 'character varying' && column.length !== (length ?? ''))
    )
      fail(name);
  }
  // Extra required columns could make inserts fail; do not silently adopt an
  // unrecognized shape, even if the required subset happens to match.
  for (const column of table.columns)
    if (!spec.columns.some((c) => c[0] === column.name)) fail(column.name);
}

function normalizeIndex(sql: string): string {
  return sql
    .replace(/"/g, '')
    .replace(/\bIF NOT EXISTS\s+/gi, '')
    .replace(/\bON\s+[\w]+\./i, 'ON ')
    .replace(/\bWHERE\s+\((\w+\s+IS\s+NULL)\)\s*$/i, 'WHERE $1')
    .replace(/\bASC\b/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/,\s*/g, ',')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .trim();
}
async function inspectIndex(
  runner: QueryRunner,
  index: OwnedIndex,
): Promise<boolean> {
  const rows = (await runner.query(
    `SELECT pg_get_indexdef(i.indexrelid) AS definition, i.indisvalid AS valid, i.indisready AS ready
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema() AND c.relname = $1`,
    [index.name],
  )) as Array<{ definition: string; valid: boolean; ready: boolean }>;
  if (!rows.length) return false;
  if (
    rows.length !== 1 ||
    !rows[0].valid ||
    !rows[0].ready ||
    normalizeIndex(rows[0].definition) !== normalizeIndex(index.sql)
  )
    throw new Error(`Cannot adopt incompatible Course index ${index.name}`);
  return true;
}
export async function validateFrozenIndexes(
  runner: QueryRunner,
  specs: readonly FrozenTable[],
): Promise<void> {
  for (const spec of specs)
    for (const index of spec.indexes) await inspectIndex(runner, index);
}
export async function ensureFrozenTables(
  runner: QueryRunner,
  specs: readonly FrozenTable[],
): Promise<void> {
  const existing = new Map<string, Table>();
  // Complete preflight before any CREATE: a bad last table/index cannot leave
  // earlier changes behind even when a caller uses transaction mode "none".
  for (const spec of specs) {
    const table = await runner.getTable(spec.name);
    if (table) {
      validateFrozenTable(table, spec);
      existing.set(spec.name, table);
    }
  }
  await validateFrozenIndexes(runner, specs);
  for (const spec of specs) {
    if (!existing.has(spec.name)) await runner.query(spec.sql);
    for (const index of spec.indexes) {
      if (await inspectIndex(runner, index)) continue;
      await runner.query(index.sql);
      // IF NOT EXISTS alone would silently accept a conflicting concurrent index.
      if (!(await inspectIndex(runner, index)))
        throw new Error(
          `Course index creation could not be verified: ${index.name}`,
        );
    }
  }
}
