import { BadRequestException } from '@nestjs/common';
import { validateCourseId } from './course-request.pipe';

describe('course identifier validation', () => {
  it('validates identifiers independently of CourseData response fields', () => {
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    expect(validateCourseId(id)).toBe(id);
  });

  it.each(['', 'not-an-id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa', '1'])(
    'rejects an invalid course identifier %p',
    (id) => {
      expect(() => validateCourseId(id)).toThrow(BadRequestException);
    },
  );
});
