import type { QueryRunner } from 'typeorm';
import { ReconcileQuizTimestampColumns1796103000000 } from './migrations/1796103000000-ReconcileQuizTimestampColumns';

describe('Quiz timestamp repair', () => {
  function runner(columns: (table: string, name: string) => boolean) {
    const renameColumn = jest.fn(async () => undefined);
    return {
      renameColumn,
      hasColumn: jest.fn(async (table: string, name: string) =>
        columns(table, name),
      ),
    };
  }

  it('renames all legacy columns without dropping data', async () => {
    const query = runner((_table, name) => !name.includes('_'));
    await new ReconcileQuizTimestampColumns1796103000000().up(
      query as unknown as QueryRunner,
    );
    expect(query.renameColumn.mock.calls).toEqual([
      ['quizzes', 'createdAt', 'created_at'],
      ['quizzes', 'updatedAt', 'updated_at'],
      ['quiz_questions', 'createdAt', 'created_at'],
      ['quiz_questions', 'updatedAt', 'updated_at'],
    ]);
  });

  it('does nothing for an already aligned schema', async () => {
    const query = runner((_table, name) => name.includes('_'));
    await new ReconcileQuizTimestampColumns1796103000000().up(
      query as unknown as QueryRunner,
    );
    expect(query.renameColumn).not.toHaveBeenCalled();
  });

  it.each(['ambiguous', 'missing'])(
    'rejects %s schemas before renaming any column',
    async (kind) => {
      const query = runner((table, name) =>
        table === 'quizzes' ? !name.includes('_') : kind === 'ambiguous',
      );
      await expect(
        new ReconcileQuizTimestampColumns1796103000000().up(
          query as unknown as QueryRunner,
        ),
      ).rejects.toThrow(kind === 'ambiguous' ? 'Ambiguous' : 'Missing');
      expect(query.renameColumn).not.toHaveBeenCalled();
    },
  );

  it('refuses an unsafe reverse migration', async () => {
    await expect(
      new ReconcileQuizTimestampColumns1796103000000().down(),
    ).rejects.toThrow('backup');
  });
});
