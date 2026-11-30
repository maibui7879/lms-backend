import type {
  MigrationInterface,
  QueryRunner,
  Table,
  TableColumn,
} from 'typeorm';
import {
  legacyIncrementalTables,
  validateFrozenTable,
  validateFrozenIndexes,
} from './frozen-legacy-tables';

// Frozen pre-incremental schema. Never derive this migration from entity metadata:
// later migrations exclusively own metadata, moderation and other added columns.
type ColumnSpec = {
  type: string;
  nullable?: boolean;
  primary?: boolean;
  length?: string;
  default?: string;
};
const uuid = (primary = false, nullable = false): ColumnSpec => ({
  type: 'uuid',
  primary,
  nullable,
  ...(primary ? { default: 'uuid' } : {}),
});
const integer = (fallback?: string, nullable = false): ColumnSpec => ({
  type: 'integer',
  nullable,
  ...(fallback ? { default: fallback } : {}),
});
const varchar = (length: string, fallback?: string): ColumnSpec => ({
  type: 'character varying',
  length,
  ...(fallback ? { default: fallback } : {}),
});
const timestamp = (nullable = false, fallback?: string): ColumnSpec => ({
  type: 'timestamp with time zone',
  nullable,
  ...(fallback ? { default: fallback } : {}),
});
const timestamps = {
  createdAt: timestamp(false, 'now'),
  updatedAt: timestamp(false, 'now'),
};

const base: Record<string, Record<string, ColumnSpec>> = {
  courses: {
    id: uuid(true),
    instructorId: uuid(),
    title: varchar('200'),
    description: { type: 'text' },
    thumbnailUrl: { type: 'text', nullable: true },
    status: varchar('20', 'DRAFT'),
    version: integer('1'),
    contentVersion: integer('1'),
    publishedRevisionId: uuid(false, true),
    ...timestamps,
  },
  chapters: {
    id: uuid(true),
    courseId: uuid(),
    revisionId: uuid(false, true),
    title: varchar('200'),
    order: integer(),
    version: integer('1'),
    ...timestamps,
  },
  lessons: {
    id: uuid(true),
    courseId: uuid(),
    revisionId: uuid(false, true),
    chapterId: uuid(),
    title: varchar('200'),
    order: integer(),
    version: integer('1'),
    ...timestamps,
  },
  learning_items: {
    id: uuid(true),
    courseId: uuid(),
    revisionId: uuid(false, true),
    lessonId: uuid(),
    title: varchar('200'),
    type: varchar('20'),
    videoUrl: { type: 'text', nullable: true },
    durationSeconds: integer(undefined, true),
    body: { type: 'text', nullable: true },
    quizId: uuid(false, true),
    assessmentVersion: integer(undefined, true),
    required: { type: 'boolean', default: 'false' },
    order: integer(),
    contentVersion: integer('1'),
    version: integer('1'),
    ...timestamps,
  },
  enrollments: {
    id: uuid(true),
    courseId: uuid(),
    userId: uuid(),
    status: varchar('20', 'ACTIVE'),
    enrolledAt: timestamp(),
    contentVersion: integer(),
  },
  course_revisions: {
    id: uuid(true),
    courseId: uuid(),
    baseContentVersion: integer(),
    contentVersion: integer(undefined, true),
    status: varchar('20', 'DRAFT'),
    createdBy: uuid(),
    createdAt: timestamp(false, 'now'),
    submittedAt: timestamp(true),
    publishedAt: timestamp(true),
    version: integer('1'),
    updateType: varchar('20', 'NORMAL'),
    migrationPolicy: varchar('40', 'KEEP_ENROLLED_VERSION'),
  },
  course_reviews: {
    id: uuid(true),
    courseId: uuid(),
    decision: varchar('10'),
    status: varchar('20'),
    reviewedBy: uuid(),
    reviewedAt: timestamp(false, 'now'),
    rejectionReason: { type: 'text', nullable: true },
    version: integer(),
  },
  course_completion_policies: {
    courseId: { type: 'uuid', primary: true },
    contentVersion: { type: 'integer', primary: true },
    requiredItemIds: { type: 'jsonb', default: '[]' },
    requiredAssessments: { type: 'jsonb', default: '[]' },
    chapterPolicies: { type: 'jsonb', default: '[]' },
    sequence: varchar('20'),
    assessmentRule: varchar('50', 'ANY_PASSED_ATTEMPT_SAME_VERSION'),
    certificateEnabled: { type: 'boolean', default: 'false' },
    updatedAt: timestamp(false, 'now'),
  },
};

// These IF-NOT-EXISTS alignment fields appeared in some complete legacy bases.
const alignment: Record<string, Record<string, ColumnSpec>> = {
  courses: { initialPublishedContentVersion: integer(undefined, true) },
  chapters: { endSectionQuiz: { type: 'jsonb', nullable: true } },
  course_revisions: {
    sourceItemIds: { type: 'jsonb', default: '{}' },
    sourceChapterIds: { type: 'jsonb', default: '{}' },
    sourceLessonIds: { type: 'jsonb', default: '{}' },
    completionPolicy: { type: 'jsonb', nullable: true },
  },
};

const later = [
  { name: 'EnrollmentOutbox1795132800000', tables: ['course_event_outbox'] },
  {
    name: 'RevisionMetadataDiscussions1795132801000',
    tables: [
      'course_revision_changes',
      'course_patch_notices',
      'course_patch_notice_reads',
      'discussions',
    ],
  },
  {
    name: 'CourseMigrationDispatch1795132802000',
    tables: ['course_migration_dispatches'],
  },
  {
    name: 'CourseAuthoring1795132803000',
    columns: {
      courses: { metadata: { type: 'jsonb', default: '{}' } },
      learning_items: {
        bodyFormat: varchar('20', 'PLAIN_TEXT'),
        attachments: { type: 'jsonb', default: '[]' },
      },
    },
  },
  {
    name: 'CourseModerationRatings1795132804000',
    tables: ['learner_course_reviews', 'course_moderation_audit'],
    columns: { courses: { moderationStatus: varchar('20', 'ACTIVE') } },
  },
  {
    name: 'CourseReports1796102000000',
    tables: ['course_reports', 'course_report_actions'],
  },
] as const;

const ddl = [
  `CREATE TABLE courses (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "instructorId" uuid NOT NULL,
    title varchar(200) NOT NULL, description text NOT NULL, "thumbnailUrl" text,
    status varchar(20) NOT NULL DEFAULT 'DRAFT', version integer NOT NULL DEFAULT 1,
    "contentVersion" integer NOT NULL DEFAULT 1, "publishedRevisionId" uuid,
    "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE chapters (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "courseId" uuid NOT NULL, "revisionId" uuid,
    title varchar(200) NOT NULL, "order" integer NOT NULL, version integer NOT NULL DEFAULT 1,
    "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE lessons (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "courseId" uuid NOT NULL, "revisionId" uuid, "chapterId" uuid NOT NULL,
    title varchar(200) NOT NULL, "order" integer NOT NULL, version integer NOT NULL DEFAULT 1,
    "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE learning_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "courseId" uuid NOT NULL, "revisionId" uuid, "lessonId" uuid NOT NULL,
    title varchar(200) NOT NULL, type varchar(20) NOT NULL, "videoUrl" text, "durationSeconds" integer, body text,
    "quizId" uuid, "assessmentVersion" integer, required boolean NOT NULL DEFAULT false, "order" integer NOT NULL,
    "contentVersion" integer NOT NULL DEFAULT 1, version integer NOT NULL DEFAULT 1,
    "createdAt" timestamptz NOT NULL DEFAULT now(), "updatedAt" timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE enrollments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "courseId" uuid NOT NULL, "userId" uuid NOT NULL,
    status varchar(20) NOT NULL DEFAULT 'ACTIVE', "enrolledAt" timestamptz NOT NULL, "contentVersion" integer NOT NULL
  )`,
  `CREATE TABLE course_revisions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "courseId" uuid NOT NULL, "baseContentVersion" integer NOT NULL,
    "contentVersion" integer, status varchar(20) NOT NULL DEFAULT 'DRAFT', "createdBy" uuid NOT NULL,
    "createdAt" timestamptz NOT NULL DEFAULT now(), "submittedAt" timestamptz, "publishedAt" timestamptz,
    version integer NOT NULL DEFAULT 1, "updateType" varchar(20) NOT NULL DEFAULT 'NORMAL',
    "migrationPolicy" varchar(40) NOT NULL DEFAULT 'KEEP_ENROLLED_VERSION'
  )`,
  `CREATE TABLE course_reviews (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "courseId" uuid NOT NULL, decision varchar(10) NOT NULL,
    status varchar(20) NOT NULL, "reviewedBy" uuid NOT NULL, "reviewedAt" timestamptz NOT NULL DEFAULT now(),
    "rejectionReason" text, version integer NOT NULL
  )`,
  `CREATE TABLE course_completion_policies (
    "courseId" uuid NOT NULL, "contentVersion" integer NOT NULL,
    "requiredItemIds" jsonb NOT NULL DEFAULT '[]'::jsonb, "requiredAssessments" jsonb NOT NULL DEFAULT '[]'::jsonb,
    "chapterPolicies" jsonb NOT NULL DEFAULT '[]'::jsonb, sequence varchar(20) NOT NULL,
    "assessmentRule" varchar(50) NOT NULL DEFAULT 'ANY_PASSED_ATTEMPT_SAME_VERSION',
    "certificateEnabled" boolean NOT NULL DEFAULT false, "updatedAt" timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY ("courseId", "contentVersion")
  )`,
];

function matches(column: TableColumn, spec: ColumnSpec): boolean {
  const type =
    (
      {
        varchar: 'character varying',
        int4: 'integer',
        timestamptz: 'timestamp with time zone',
      } as Record<string, string>
    )[column.type] ?? column.type;
  if (
    type !== spec.type ||
    column.isNullable !== !!spec.nullable ||
    column.isPrimary !== !!spec.primary ||
    (spec.length && column.length !== spec.length)
  )
    return false;
  if (!spec.default) return true;
  const value = String(column.default ?? '');
  if (spec.default === 'uuid')
    return (
      (column.isGenerated && column.generationStrategy === 'uuid') ||
      /\b(gen_random_uuid|uuid_generate_v4)\(\)/.test(value)
    );
  if (spec.default === 'now')
    return /^(now\(\)|CURRENT_TIMESTAMP)$/i.test(value);
  return (
    value.replace(/::[a-z ]+/gi, '').replace(/[()']/g, '') === spec.default
  );
}

export class InitialCourseSchema1795132799000 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    // Scope discovery to the active schema; getTables() without paths also
    // enumerates PostgreSQL catalog and unrelated application schemas.
    const relations = (await runner.query(
      `SELECT table_name AS name, table_type AS kind FROM information_schema.tables WHERE table_schema = current_schema()`,
    )) as Array<{ name: string; kind: string }>;
    const knownTables = new Set([
      'migrations',
      ...Object.keys(base),
      ...later.flatMap((m) => ('tables' in m ? [...m.tables] : [])),
    ]);
    // Other services can share the database. Inspect only Course-owned names;
    // unrelated tables/views and their ledger entries must remain untouched.
    const ownedRelations = relations.filter((r) => knownTables.has(r.name));
    for (const relation of ownedRelations)
      if (relation.kind !== 'BASE TABLE')
        throw new Error(
          `Cannot adopt partial or unknown Course schema: unexpected relation ${relation.name}`,
        );
    const tables = ownedRelations.length
      ? await runner.getTables(ownedRelations.map((r) => r.name))
      : [];
    const appTables = tables.filter(
      (t) =>
        knownTables.has(t.name.split('.').pop()!) &&
        t.name.split('.').pop() !== 'migrations',
    );
    const ledger = tables.find((t) => t.name.split('.').pop() === 'migrations');
    const applied = new Set<string>(
      ledger
        ? (
            (await runner.query('SELECT name FROM "migrations"')) as Array<{
              name: string;
            }>
          ).map((r) => r.name)
        : [],
    );
    if (!appTables.length) {
      if (later.some((m) => applied.has(m.name)))
        throw new Error(
          'Cannot adopt partial or unknown Course schema: migration history exists without base tables',
        );
      for (const sql of ddl) await runner.query(sql);
      return;
    }
    const allowedTables = new Set([
      ...Object.keys(base),
      ...legacyIncrementalTables.map((t) => t.name),
    ]);
    const extraColumns: Record<string, Record<string, ColumnSpec>> = {};
    for (const migration of later) {
      if (!applied.has(migration.name)) continue;
      if ('tables' in migration)
        migration.tables.forEach((t) => allowedTables.add(t));
      if ('columns' in migration)
        for (const [table, columns] of Object.entries(migration.columns))
          extraColumns[table] = { ...extraColumns[table], ...columns };
    }
    const found = new Map<string, Table>(
      appTables.map((t) => [t.name.split('.').pop()!, t]),
    );
    const fail = (detail: string): never => {
      throw new Error(
        `Cannot adopt partial or unknown Course schema: ${detail}. Restore/verify the complete legacy base before running migrations.`,
      );
    };
    for (const name of found.keys())
      if (!allowedTables.has(name)) fail(`unexpected table ${name}`);
    for (const migration of later) {
      if (!applied.has(migration.name)) continue;
      if ('tables' in migration)
        for (const name of migration.tables)
          if (!found.has(name)) fail(`missing migrated table ${name}`);
    }
    for (const [name, columns] of Object.entries(base)) {
      const table = found.get(name);
      if (!table) fail(`missing table ${name}`);
      const allowed = { ...columns, ...alignment[name], ...extraColumns[name] };
      for (const [columnName, spec] of Object.entries({
        ...columns,
        ...extraColumns[name],
      })) {
        const column = table!.columns.find((c) => c.name === columnName);
        if (!column || !matches(column, spec))
          fail(`incompatible ${name}.${columnName}`);
      }
      for (const column of table!.columns)
        if (!allowed[column.name] || !matches(column, allowed[column.name]))
          fail(`unknown/incompatible ${name}.${column.name}`);
    }
    for (const spec of legacyIncrementalTables) {
      const table = found.get(spec.name);
      if (table) validateFrozenTable(table, spec);
    }
    await validateFrozenIndexes(runner, legacyIncrementalTables);
    // Complete legacy base: deliberately no DDL or data writes. Existing
    // incremental migration ledger entries remain authoritative.
  }
  down(): Promise<void> {
    throw new Error(
      'Initial Course schema may have been adopted; restore a backup rather than dropping legacy data',
    );
  }
}
