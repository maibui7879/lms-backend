import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';

@Injectable()
export class CourseCacheService implements OnModuleDestroy {
  private readonly client: Redis | null;
  private readonly ttlSeconds: number;

  constructor() {
    const url = process.env.REDIS_URL?.trim();
    this.client = url
      ? new Redis(url, {
          lazyConnect: true,
          enableOfflineQueue: false,
          maxRetriesPerRequest: 1,
        })
      : null;
    const ttl = Number(process.env.COURSE_CACHE_TTL_SECONDS ?? 60);
    this.ttlSeconds = Number.isInteger(ttl) && ttl > 0 ? ttl : 60;
  }

  async get<T>(key: string): Promise<T | null> {
    if (!this.client) return null;
    try {
      const value = await this.client.get(key);
      return value ? (JSON.parse(value) as T) : null;
    } catch {
      return null;
    }
  }

  async set<T>(key: string, value: T): Promise<void> {
    if (!this.client) return;
    try {
      await this.client.set(key, JSON.stringify(value), 'EX', this.ttlSeconds);
    } catch {
      // Cache failures must never make the primary API fail.
    }
  }

  async delete(key: string): Promise<void> {
    if (!this.client) return;
    try {
      await this.client.del(key);
    } catch {
      // Cache failures must never make the primary API fail.
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client) await this.client.quit().catch(() => undefined);
  }
}
