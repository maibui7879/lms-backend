import { mapConcurrent } from './map-concurrent';

describe('mapConcurrent provider concurrency', () => {
  it('refills free slots without waiting for the slow first request and preserves output order', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let active = 0;
    let peak = 0;
    const started: number[] = [];
    const mapped = mapConcurrent([0, 1, 2, 3, 4], 2, async (value) => {
      started.push(value);
      peak = Math.max(peak, ++active);
      if (value === 0) await gate;
      else await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return value * 10;
    });
    try {
      for (let tick = 0; tick < 5; tick++)
        await new Promise<void>((resolve) => setImmediate(resolve));
      expect(started).toEqual([0, 1, 2, 3, 4]);
      expect(peak).toBe(2);
    } finally {
      release();
    }
    expect(await mapped).toEqual([0, 10, 20, 30, 40]);
  });
  it('stops scheduling new calls after an error and waits for active calls to settle', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: number[] = [];
    const error = new Error('provider unavailable');
    let settled = false;
    const mapped = mapConcurrent([0, 1, 2, 3], 2, async (value) => {
      started.push(value);
      if (value === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        throw error;
      }
      await gate;
      return value;
    });
    const observed = mapped.then(
      () => {
        settled = true;
        return null;
      },
      (failure: unknown) => {
        settled = true;
        return failure;
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(started).toEqual([0, 1]);
    expect(settled).toBe(false);
    release();
    expect(await observed).toBe(error);
    expect(started).toEqual([0, 1]);
  });
  it('does not call providers for an empty list', async () => {
    const operation = jest.fn();
    expect(await mapConcurrent([], 4, operation)).toEqual([]);
    expect(operation).not.toHaveBeenCalled();
  });
});
