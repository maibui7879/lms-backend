import type { QueryRunner } from 'typeorm';
import { InitQuizSchema1795999000000 } from './migrations/1795999000000-InitQuizSchema';

describe('Quiz bootstrap migration', () => {
  it('creates the frozen schema and indexes on an empty database', async () => {
    const query = jest.fn();
    await new InitQuizSchema1795999000000().up({
      hasTable: async () => false,
      query,
    } as unknown as QueryRunner);
    expect(
      query.mock.calls.filter(([sql]) => sql.startsWith('CREATE TABLE')),
    ).toHaveLength(6);
    expect(
      query.mock.calls.filter(([sql]) => sql.startsWith('CREATE TYPE')),
    ).toHaveLength(7);
    expect(
      query.mock.calls.filter(([sql]) => sql.startsWith('CREATE INDEX')),
    ).toHaveLength(5);
  });
  it('adopts a complete existing schema without changing user data', async () => {
    const query = jest.fn();
    await new InitQuizSchema1795999000000().up({
      hasTable: async () => true,
      query,
    } as unknown as QueryRunner);
    expect(query).not.toHaveBeenCalled();
  });
  it('refuses partial schemas instead of guessing a repair', async () => {
    const query = jest.fn();
    await expect(
      new InitQuizSchema1795999000000().up({
        hasTable: async (name: string) => name === 'quizzes',
        query,
      } as unknown as QueryRunner),
    ).rejects.toThrow('Partial Quiz schema');
    expect(query).not.toHaveBeenCalled();
  });
  it('never drops adopted user tables on rollback', async () => {
    await expect(new InitQuizSchema1795999000000().down()).rejects.toThrow(
      'backup/restore',
    );
  });
});
