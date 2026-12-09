import * as argon2 from 'argon2';
import ids from '@lms/contracts/fixtures/ids.json';
import AppDataSource from '../data-source';
import { UserEntity } from '../../modules/users/entities/user.entity';

async function seedDemo() {
  if (!['development', 'test'].includes(process.env.NODE_ENV ?? ''))
    throw new Error('Demo accounts are for development/test only.');
  const password = process.env.DEMO_PASSWORD;
  if (!password || password.length < 12)
    throw new Error('Set DEMO_PASSWORD (at least 12 characters).');
  const accounts = [
    { id: ids.users.studentA, role: 'STUDENT', email: 'student@demo.example' },
    {
      id: ids.users.instructorA,
      role: 'INSTRUCTOR',
      email: 'instructor@demo.example',
    },
    { id: ids.users.adminA, role: 'ADMIN', email: 'admin@demo.example' },
  ] as const;
  await AppDataSource.initialize();
  try {
    await AppDataSource.transaction(async (manager) => {
      const users = manager.getRepository(UserEntity);
      for (const account of accounts) {
        const existing = await users.findOneBy([
          { id: account.id },
          { email: account.email },
        ]);
        if (existing) {
          if (
            existing.id !== account.id ||
            existing.email !== account.email ||
            existing.role !== account.role
          )
            throw new Error('Demo account conflicts with an existing user.');
          continue;
        }
        await users.insert({
          ...account,
          displayName: account.role + ' Demo',
          passwordHash: await argon2.hash(password),
          status: 'ACTIVE',
          emailVerifiedAt: new Date(),
        });
      }
    });
  } finally {
    await AppDataSource.destroy();
  }
}

void seedDemo().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Demo seed failed.');
  process.exitCode = 1;
});
