import { CertificatesService } from './certificates.service';

function fixture() {
  const enrollment = {
    courseId: 'course',
    userId: 'user',
    enrollmentId: 'enrollment',
    contentVersion: 1,
    enrolledAt: '2026-01-01T00:00:00Z',
  };
  const course = {
    enrolledCourses: async function* () {
      yield { enrollment, course: { title: 'Course' } };
    },
    assertEnrollmentCurrent: jest.fn().mockResolvedValue(undefined),
    structure: jest.fn().mockResolvedValue({}),
  };
  const repository = {
    replay: jest.fn().mockResolvedValue(null),
    findVersion: jest.fn().mockResolvedValue(null),
    issue: jest.fn().mockResolvedValue({}),
  };
  const service = new CertificatesService(
    course as never,
    {} as never,
    repository as never,
    {} as never,
  );
  return { course, repository, service };
}
describe('Certificate current learner access', () => {
  const context = {
    userId: 'user',
    authorization: 'Bearer fixture',
    requestId: 'request',
  };
  it('rejects a replay when the current enrollment is no longer valid', async () => {
    const f = fixture();
    f.course.assertEnrollmentCurrent.mockRejectedValueOnce(
      new Error('Enrollment required'),
    );
    f.repository.replay.mockResolvedValue({ id: 'old-certificate' });
    await expect(
      f.service.issue('course', 'same-key', context),
    ).rejects.toThrow('Enrollment required');
    expect(f.repository.replay).not.toHaveBeenCalled();
    expect(f.repository.issue).not.toHaveBeenCalled();
  });
  it('rechecks access after fetching the course snapshot and before issuing', async () => {
    const f = fixture();
    f.course.assertEnrollmentCurrent
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Course suspended'));
    await expect(f.service.issue('course', 'new-key', context)).rejects.toThrow(
      'Course suspended',
    );
    expect(f.course.structure).toHaveBeenCalledTimes(1);
    expect(f.repository.issue).not.toHaveBeenCalled();
  });
});
