import { DataSource } from 'typeorm';
import type { OnApplicationBootstrap } from '@nestjs/common';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';

const warmConnections = 4;

@Module({
  imports: [
    ConfigModule,
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const dbUrl = config.getOrThrow<string>('DATABASE_URL');
        const isLocal =
          dbUrl.includes('localhost') || dbUrl.includes('127.0.0.1');

        return {
          type: 'postgres' as const,
          url: dbUrl,
          autoLoadEntities: true,
          synchronize: false,
          ssl: isLocal ? false : { rejectUnauthorized: false },
          extra: {
            min: process.env.NODE_ENV === 'production' ? warmConnections : 1,
            idleTimeoutMillis: 120000,
          },
          retryAttempts: 5,
          retryDelay: 2000,
          extra: {
            max: Number(config.get('DB_POOL_MAX', 20)),
            idleTimeoutMillis: 30000,
            connectionTimeoutMillis: 3000,
          },
        };
      },
    }),
  ],
})
export class DatabaseModule implements OnApplicationBootstrap {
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
}
