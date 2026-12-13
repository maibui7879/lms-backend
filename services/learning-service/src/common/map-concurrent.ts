/** Refill free slots, preserve input order, and drain active work on failure. */
export async function mapConcurrent<T, R>(
  values: readonly T[],
  limit: number,
  operation: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new RangeError('Concurrency must be a positive integer');
  const results: R[] = [];
  let cursor = 0;
  let failed = false;
  let failure: unknown;
  await Promise.all(
    Array.from({ length: Math.min(limit, values.length) }, async () => {
      while (!failed) {
        const index = cursor++;
        if (index >= values.length) return;
        try {
          results[index] = await operation(values[index]!, index);
        } catch (error) {
          if (!failed) failure = error;
          failed = true;
        }
      }
    }),
  );
  if (failed) throw failure;
  return results;
}
