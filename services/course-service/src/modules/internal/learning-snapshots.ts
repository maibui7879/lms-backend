import type { CourseContentReferenceQuery } from '@lms/contracts';
import type { EntityManager } from 'typeorm';
import type { Chapter } from '../chapters/entities/chapter.entity';
import type { CompletionPolicy } from '../completion-policy/entities/completion-policy.entity';
import type { Lesson } from '../lessons/entities/lesson.entity';
import type { LearningItem } from '../learning-items/entities/learning-item.entity';

type SnapshotRow = {
  id: string | null;
  requested: number;
  currentVersion: number;
  initialVersion: number | null;
  revisionId: string | null;
  chapters: Chapter[];
  lessons: Lesson[];
  items: LearningItem[];
  policy: CompletionPolicy | null;
};

// One MVCC snapshot for all requested versions. Aggregate each collection
// independently so joining lessons and items cannot multiply chapter rows.
export function readLearningSnapshots(
  manager: EntityManager,
  requests: CourseContentReferenceQuery[],
) {
  return manager.query<SnapshotRow[]>(
    `
    WITH requested AS (
      SELECT * FROM unnest($1::uuid[], $2::int[]) WITH ORDINALITY
        AS k(course_id, version, ord)
    )
    SELECT c.id, k.version AS requested, c."contentVersion" AS "currentVersion",
      COALESCE(c."initialPublishedContentVersion",
        CASE WHEN c."publishedRevisionId" IS NULL THEN c."contentVersion" END) AS "initialVersion",
      r.id AS "revisionId", to_jsonb(p) AS policy,
      COALESCE((SELECT jsonb_agg(to_jsonb(ch) - 'createdAt' - 'updatedAt' ORDER BY ch."order") FROM chapters ch
        WHERE ch."courseId" = c.id AND ch."revisionId" IS NOT DISTINCT FROM r.id), '[]') AS chapters,
      COALESCE((SELECT jsonb_agg(to_jsonb(l) - 'createdAt' - 'updatedAt' ORDER BY l."order") FROM lessons l
        WHERE l."courseId" = c.id AND l."revisionId" IS NOT DISTINCT FROM r.id), '[]') AS lessons,
      COALESCE((SELECT jsonb_agg(
        jsonb_build_object('id', i.id, 'courseId', i."courseId", 'revisionId', i."revisionId",
          'lessonId', i."lessonId", 'type', i.type, 'title', i.title, 'required', i.required,
          'order', i."order", 'version', i.version, 'contentVersion', i."contentVersion")
        || CASE i.type
          WHEN 'VIDEO' THEN jsonb_build_object('videoUrl', i."videoUrl",
            'durationSeconds', i."durationSeconds", 'attachments', i.attachments)
          WHEN 'READING' THEN jsonb_build_object('body', i.body, 'bodyFormat', i."bodyFormat")
          ELSE jsonb_build_object('quizId', i."quizId", 'assessmentVersion', i."assessmentVersion")
        END ORDER BY i."order") FROM learning_items i
        WHERE i."courseId" = c.id AND i."revisionId" IS NOT DISTINCT FROM r.id), '[]') AS items
    FROM requested k
    LEFT JOIN courses c ON c.id = k.course_id
    LEFT JOIN course_revisions r ON r."courseId" = c.id
      AND r."contentVersion" = k.version AND r.status = 'PUBLISHED'
    LEFT JOIN course_completion_policies p ON p."courseId" = c.id
      AND p."contentVersion" = k.version
    ORDER BY k.ord
    `,
    [requests.map((r) => r.courseId), requests.map((r) => r.contentVersion)],
  );
}
