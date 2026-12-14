import { ForbiddenException } from '@nestjs/common';
import type { Repository } from 'typeorm';
import { getMockUser } from '@lms/auth';
import { CoursesService } from './courses.service';
import { Course } from './entities/course.entity';
import { Enrollment } from '../enrollments/entities/enrollment.entity';

it('rejects inactive Instructor before reaching persistence', async () => {
  const create = jest.fn();
  const service = new CoursesService(
    {
      create,
    } as unknown as Repository<Course>,
    {} as never,
    {} as never,
    {} as never,
    { findOneBy: jest.fn() } as unknown as Repository<Enrollment>,
    {} as never,
  );
  await expect(
    service.create(
      { title: 'Course', description: '' },
      { ...getMockUser('instructorA'), status: 'INACTIVE' },
    ),
  ).rejects.toBeInstanceOf(ForbiddenException);
  expect(create).not.toHaveBeenCalled();
});

it('scopes each location batch to the active owner and rejects malformed or oversized batches', async () => {
  const query = jest.fn().mockResolvedValue([]);
  const service = new CoursesService(
    { manager: { query } } as unknown as Repository<Course>,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const user = getMockUser('instructorA');
  const ref = [user.id, user.id, '', user.id, '', 1].join(':');
  await expect(
    service.quizLocations(ref, { ...user, status: 'INACTIVE' }),
  ).rejects.toBeInstanceOf(ForbiddenException);
  await expect(service.quizLocations('invalid', user)).rejects.toThrow();
  await expect(
    service.quizLocations(Array(21).fill(ref).join(','), user),
  ).rejects.toThrow();
  expect(query).not.toHaveBeenCalled();
  await service.quizLocations(ref, user);
  expect(query).toHaveBeenCalledWith(
    expect.stringContaining('c."instructorId"=$2'),
    [expect.any(String), user.id],
  );
});

it('checks course ownership and scopes editor revisions to that course', async () => {
  const user = getMockUser('instructorA');
  const findOneBy = jest.fn().mockResolvedValue(null);
  const service = new CoursesService(
    {
      findOneBy: jest
        .fn()
        .mockResolvedValue({ id: user.id, instructorId: user.id }),
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { findOneBy } as never,
  );
  await expect(
    service.editor(user.id, { ...user, id: 'another' }, 'revision'),
  ).rejects.toBeInstanceOf(ForbiddenException);
  expect(findOneBy).not.toHaveBeenCalled();
  await expect(service.editor(user.id, user, 'revision')).rejects.toThrow(
    'Course revision not found',
  );
  expect(findOneBy).toHaveBeenCalledWith({ id: 'revision', courseId: user.id });
});

it('uses enrolled version for summary, omits content and refuses access without enrollment', async () => {
  const user = { ...getMockUser('instructorA'), role: 'STUDENT' as const };
  const course = {
    id: 'c',
    instructorId: 'owner',
    status: 'PUBLISHED',
    contentVersion: 3,
    publishedRevisionId: 'current',
  };
  const chapters = jest
    .fn()
    .mockResolvedValue([{ id: 'ch', title: 'Chapter' }]);
  const lessons = jest
    .fn()
    .mockResolvedValue([{ id: 'l', chapterId: 'ch', title: 'Lesson' }]);
  const enrollment = jest
    .fn()
    .mockResolvedValueOnce(null)
    .mockResolvedValue({ contentVersion: 2 });
  const revisions = jest
    .fn()
    .mockResolvedValueOnce({ id: 'older' })
    .mockResolvedValue(null);
  const service = new CoursesService(
    { findOneBy: jest.fn().mockResolvedValue(course) } as never,
    { find: chapters } as never,
    { find: lessons } as never,
    {} as never,
    { findOneBy: enrollment } as never,
    { findOneBy: revisions } as never,
  );
  await expect(service.outlineSummary('c', user)).rejects.toBeInstanceOf(
    ForbiddenException,
  );
  expect(chapters).not.toHaveBeenCalled();
  await expect(service.outlineSummary('c', user)).resolves.toEqual({
    courseId: 'c',
    revisionId: 'older',
    contentVersion: 2,
    chapters: [
      { id: 'ch', title: 'Chapter', lessons: [{ id: 'l', title: 'Lesson' }] },
    ],
  });
  for (const find of [chapters, lessons])
    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { courseId: 'c', revisionId: 'older' },
      }),
    );
  await expect(service.outlineSummary('c', user)).rejects.toThrow(
    'enrolled course content version',
  );
});
