import type { CourseMetadata, CourseQuery } from '@lms/contracts';
import { Raw } from 'typeorm';

const metadataKeys = [
  'subtitle',
  'tags',
  'level',
  'language',
  'prerequisites',
  'targetAudience',
  'learningOutcomes',
  'descriptionFormat',
] as const satisfies readonly (keyof CourseMetadata)[];

/** Normalize legacy JSONB strings on read and all new category writes. */
export function courseMetadata(
  input: CourseMetadata,
): Omit<CourseMetadata, 'category'> & { category?: string[] } {
  const metadata = Object.fromEntries(
    metadataKeys
      .filter((key) => input[key] !== undefined)
      .map((key) => [key, input[key]]),
  );
  if (input.category === undefined) return metadata;
  const categories = Array.isArray(input.category)
    ? input.category
    : [input.category];
  return {
    ...metadata,
    category: [
      ...new Set(categories.map((value) => value.trim()).filter(Boolean)),
    ],
  };
}

export function courseMetadataFilter(query: CourseQuery) {
  const filters = {
    ...(query.tag !== undefined ? { tags: [query.tag] } : {}),
    ...(query.level !== undefined ? { level: query.level } : {}),
    ...(query.language !== undefined ? { language: query.language } : {}),
  };
  if (!Object.keys(filters).length && query.category === undefined) return {};
  return {
    metadata: Raw(
      (alias) => {
        const base = `${alias} @> CAST(:courseMetadata AS jsonb)`;
        if (query.category === undefined) return base;
        return `(${base}) AND (${alias} @> CAST(:courseCategoryList AS jsonb) OR ${alias} @> CAST(:courseCategoryLegacy AS jsonb))`;
      },
      {
        courseMetadata: JSON.stringify(filters),
        ...(query.category !== undefined
          ? {
              courseCategoryList: JSON.stringify({
                category: [query.category.trim()],
              }),
              courseCategoryLegacy: JSON.stringify({
                category: query.category.trim(),
              }),
            }
          : {}),
      },
    ),
  };
}
