import {
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { AuthUser } from '@lms/contracts';
import { CoursesService } from './courses.service';
import { validateCourseId } from './dto/course-request.pipe';

@Injectable()
export class CourseOwnerGuard implements CanActivate {
  constructor(private readonly courses: CoursesService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<{
      params: { id: string };
      user: AuthUser;
    }>();
    await this.courses.getInstructorCourse(
      validateCourseId(request.params.id),
      request.user,
    );
    return true;
  }
}
