import { randomUUID } from 'node:crypto';
import { LearningContentQueryPipe } from './learning-content-query.pipe';

describe('PRG-01 optional course snapshot hints', () => {
  const pipe = new LearningContentQueryPipe();
  it('preserves callers that do not supply hints', () => {
    expect(pipe.transform({})).toEqual({});
  });
  it('validates UUIDs and coerces a version from HTTP query strings', () => {
    const id = randomUUID();
    expect(
      pipe.transform({ courseId: id.toUpperCase(), contentVersion: '1' }),
    ).toEqual({ courseId: id, contentVersion: 1 });
  });
  it.each([
    { contentVersion: '1' },
    { courseId: 'invalid' },
    { courseId: randomUUID(), contentVersion: 'wrong' },
    { courseId: [randomUUID(), randomUUID()] },
    { courseId: randomUUID(), contentVersion: '-1' },
    { courseId: randomUUID(), contentVersion: '0' },
    { courseId: randomUUID(), contentVersion: '1.5' },
  ])('rejects malformed or incomplete hints %j', (query) => {
    expect(() => pipe.transform(query)).toThrow();
  });
});
