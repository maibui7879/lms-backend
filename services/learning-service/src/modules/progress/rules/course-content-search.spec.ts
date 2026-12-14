import type { EnrollmentSnapshotData } from '@lms/contracts';
import { courseContentSearch } from './course-content-search';
import type { CourseLearningStructure } from '@lms/contracts';

describe('PRG-01 bounded content lookup', () => {
  const entries = Array.from({ length: 11 }, (_, index) => ({
    courseId: String(index),
  })) as EnrollmentSnapshotData[];
  async function* enrolled() {
    yield* entries;
  }
  const structure = {} as CourseLearningStructure;

  it('bounds reads to four, handles out-of-order replies and keeps enrollment order', async () => {
    let active = 0,
      peak = 0;
    const order: string[] = [];
    for await (const { enrollment } of courseContentSearch(
      enrolled(),
      async (e) => {
        active++;
        peak = Math.max(peak, active);
        // The second course finishes before the first one.
        if (e.courseId === '0')
          await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));
        active--;
        return {
          ...structure,
          outline: { courseId: e.courseId },
        } as CourseLearningStructure;
      },
    )) {
      order.push(enrollment.courseId);
    }
    expect(peak).toBe(4);
    expect(order).toEqual(entries.map((e) => e.courseId));
  });

  it('ignores a later failure after an earlier match and closes the enrollment iterator', async () => {
    const close = jest.fn();
    async function* iterator() {
      try {
        yield* entries;
      } finally {
        close();
      }
    }
    const load = jest.fn(async (e: EnrollmentSnapshotData) => {
      if (e.courseId === '3') throw new Error('later course is unavailable');
      return structure;
    });
    for await (const entry of courseContentSearch(iterator(), load)) {
      expect(entry.enrollment.courseId).toBe('0');
      break;
    }
    // Let the already-started reads settle, including a rejected one.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(load).toHaveBeenCalledTimes(4);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('propagates an earlier upstream error instead of skipping to a match', async () => {
    const error = new Error('earlier course unavailable');
    const run = async () => {
      for await (const _entry of courseContentSearch(enrolled(), async () => {
        throw error;
      })) {
        throw new Error('must not yield');
      }
    };
    await expect(run()).rejects.toBe(error);
  });

  it('does not let a later enrollment-page error hide an earlier match', async () => {
    async function* iterator() {
      yield entries[0]!;
      throw new Error('next page failed');
    }
    for await (const row of courseContentSearch(
      iterator(),
      async () => structure,
    )) {
      expect(row.enrollment).toBe(entries[0]);
      break;
    }
  });

  it('surfaces an enrollment-page error when no prior result matched', async () => {
    const error = new Error('next page failed');
    async function* iterator() {
      yield entries[0]!;
      throw error;
    }
    const run = async () => {
      for await (const _row of courseContentSearch(
        iterator(),
        async () => structure,
      )) {
        // Exhaust the search without a match.
      }
    };
    await expect(run()).rejects.toBe(error);
  });
});
