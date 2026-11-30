import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddUserProfileColumns1795400001000 implements MigrationInterface {
  name = 'AddUserProfileColumns1795400001000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "users"
        ADD COLUMN IF NOT EXISTS "first_name" varchar(100),
        ADD COLUMN IF NOT EXISTS "last_name" varchar(100),
        ADD COLUMN IF NOT EXISTS "phone_number" varchar(20),
        ADD COLUMN IF NOT EXISTS "date_of_birth" date,
        ADD COLUMN IF NOT EXISTS "gender" varchar(16),
        ADD COLUMN IF NOT EXISTS "github_url" varchar(255),
        ADD COLUMN IF NOT EXISTS "linkedin_url" varchar(255),
        ADD COLUMN IF NOT EXISTS "password_changed_at" timestamptz
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "users"
        DROP COLUMN IF EXISTS "password_changed_at",
        DROP COLUMN IF EXISTS "linkedin_url",
        DROP COLUMN IF EXISTS "github_url",
        DROP COLUMN IF EXISTS "gender",
        DROP COLUMN IF EXISTS "date_of_birth",
        DROP COLUMN IF EXISTS "phone_number",
        DROP COLUMN IF EXISTS "last_name",
        DROP COLUMN IF EXISTS "first_name"
    `);
  }
}
