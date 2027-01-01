import { expect, test } from 'bun:test';
import { createTestDatabase } from '../platform/create-test-database';
import { seedProjectImp } from '../platform/seed-project-imp';
import { readAskByName } from './read-ask-by-name';

function setupTest() {
  return createTestDatabase();
}

test('it asks for the imp of that name that is in no project', async () => {
  const ctx = await setupTest();
  const plain = await seedProjectImp(ctx, { name: 'dev' });

  await seedProjectImp(ctx, { name: 'dev', project: 'shop' });

  const ask = await readAskByName(ctx.db, 'dev');

  expect(ask).toStrictEqual({ id: plain.id, by: 'impd', reference: 'dev' });
});

test('it throws for a name that no imp has', async () => {
  const ctx = await setupTest();

  await expect(readAskByName(ctx.db, 'dev')).rejects.toThrow('no imp named dev');
});
