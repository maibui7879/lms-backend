import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type {
  CreateCourseSkillRequest,
  UpdateCourseSkillRequest,
} from '@lms/contracts';
import { In } from 'typeorm';
import { apiError } from '../../../common/api-error';
import { LearningDatabase } from '../../../database/learning-database';
import { CourseSkill } from '../entities/course-skill.entity';

@Injectable()
export class CourseSkillsRepository {
  constructor(private readonly database: LearningDatabase) {}

  list(courseId: string, activeOnly: boolean) {
    return this.database.run((database) =>
      database.getRepository(CourseSkill).find({
        where: activeOnly ? { courseId, status: 'ACTIVE' } : { courseId },
        order: { createdAt: 'ASC', id: 'ASC' },
      }),
    );
  }

  async get(courseId: string, id: string) {
    const skill = await this.database.run((database) =>
      database.getRepository(CourseSkill).findOneBy({ courseId, id }),
    );
    if (!skill) throw apiError('NOT_FOUND', 'Skill not found in the course');
    return skill;
  }

  async findActiveIds(courseId: string, ids: string[]): Promise<string[]> {
    const skills = await this.database.run((database) =>
      database.getRepository(CourseSkill).find({
        select: { id: true },
        where: { courseId, id: In(ids), status: 'ACTIVE' },
      }),
    );
    return skills.map(({ id }) => id);
  }

  create(courseId: string, input: CreateCourseSkillRequest) {
    const now = new Date();
    const skill: CourseSkill = {
      ...input,
      id: randomUUID(),
      courseId,
      status: 'ACTIVE',
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    return this.database.run(async (database) => {
      await database.getRepository(CourseSkill).insert(skill);
      return skill;
    });
  }

  update(courseId: string, id: string, input: UpdateCourseSkillRequest) {
    const { expectedVersion, ...changes } = input;
    return this.database.run(async (database) => {
      const skills = database.getRepository(CourseSkill);
      // PostgreSQL rechecks the version after a concurrent update releases its lock.
      const result = await skills
        .createQueryBuilder()
        .update()
        .set({
          ...changes,
          version: () => 'version + 1',
          updatedAt: new Date(),
        })
        .where({ courseId, id, version: expectedVersion })
        .returning('*')
        .execute();
      const row = result.raw[0] as
        | (Pick<CourseSkill, 'name' | 'description' | 'status' | 'version'> & {
            created_at: Date;
            updated_at: Date;
          })
        | undefined;
      if (row)
        return skills.create({
          id,
          courseId,
          name: row.name,
          description: row.description,
          status: row.status,
          version: row.version,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        });
      if (!(await skills.existsBy({ courseId, id })))
        throw apiError('NOT_FOUND', 'Skill not found in the course');
      throw apiError('VERSION_CONFLICT', 'Reload the latest skill');
    });
  }
}
