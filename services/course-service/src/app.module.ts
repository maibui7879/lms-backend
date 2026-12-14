import { DataSource } from 'typeorm';
import type { OnApplicationBootstrap } from '@nestjs/common';
import { Module } from '@nestjs/common';
import { CourseReportsModule } from './modules/course-reports/course-reports.module';
import { ModerationModule } from './modules/moderation/moderation.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { HealthController } from './health/health.controller';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { APP_FILTER } from '@nestjs/core';
import type { MiddlewareConsumer, NestModule } from '@nestjs/common';
import { requestContext } from './common/request-context';
import { CoursesModule } from './modules/courses/courses.module';
import {
  databaseOptions,
  envFiles,
  validateEnvironment,
  warmConnections,
} from './config';
import { HttpExceptionFilter } from './common/http-exception.filter';
import { CourseRevisionsModule } from './modules/course-revisions/course-revisions.module';
import { ChaptersModule } from './modules/chapters/chapters.module';
import { LessonsModule } from './modules/lessons/lessons.module';
import { LearningItemsModule } from './modules/learning-items/learning-items.module';
import { EnrollmentsModule } from './modules/enrollments/enrollments.module';
import { CompletionPolicyModule } from './modules/completion-policy/completion-policy.module';
import { DiscussionsModule } from './modules/discussions/discussions.module';
import { InternalModule } from './modules/internal/internal.module';
import { RevisionMetadataModule } from './modules/revision-metadata/revision-metadata.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: envFiles,
      validate: validateEnvironment,
    }),
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        databaseOptions({
          NODE_ENV: config.get('NODE_ENV'),
          DATABASE_URL: config.get('DATABASE_URL'),
          DB_SYNC: config.get('DB_SYNC'),
          MOCK_AUTH: config.get('MOCK_AUTH'),
          PORT: config.get('PORT'),
        }),
    }),
    CoursesModule,
    CourseReportsModule,
    CourseRevisionsModule,
    ModerationModule,
    ChaptersModule,
    LessonsModule,
    LearningItemsModule,
    EnrollmentsModule,
    CompletionPolicyModule,
    DiscussionsModule,
    InternalModule,
    RevisionMetadataModule,
  ],
  controllers: [AppController, HealthController],
  providers: [
    AppService,
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
  ],
})
export class AppModule implements NestModule, OnApplicationBootstrap {
  constructor(private readonly database: DataSource) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV !== 'production') return;
    // A single page fans out to concurrent reads. Warm existing pool capacity
    // once, without raising the pool limit or making readiness depend on it.
    await Promise.allSettled(
      Array.from({ length: warmConnections }, () =>
        this.database.query('SELECT 1'),
      ),
    );
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(requestContext).forRoutes('*');
  }
}
