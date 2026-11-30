import { parseContract } from '@lms/contracts';
import providers from './fixtures/learning-providers.mock.json';

describe('Learning provider fixtures match current contracts', () => {
  it('provides a published, active CourseData without requiring a DB or broker', () => {
    const course = parseContract(
      'CourseData',
      providers.course.publishedCourse,
    );
    expect(course.status).toBe('PUBLISHED');
    expect(course.moderationStatus).toBe('ACTIVE');
  });

  it('keeps moderationStatus required instead of weakening the contract', () => {
    const { moderationStatus: _status, ...incomplete } =
      providers.course.publishedCourse;
    expect(() => parseContract('CourseData', incomplete)).toThrow();
  });

  it('provides valid enrollment and learning structure fixtures', () => {
    expect(() =>
      parseContract('EnrollmentSnapshotData', providers.course.enrollment),
    ).not.toThrow();
    expect(() =>
      parseContract('CourseLearningStructure', providers.course.structure),
    ).not.toThrow();
  });
});
