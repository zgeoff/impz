import { expect, test } from 'bun:test';
import { createTestDatabase } from '../platform/create-test-database';
import { seedProjectImp } from '../platform/seed-project-imp';
import { withNamedImp } from './with-named-imp';

test('it gives the command the ID of the imp with the name, and answers with its result', async () => {
  const ctx = await createTestDatabase();
  const imp = await seedProjectImp(ctx, { name: 'dev' });
  const asked = await withNamedImp(ctx.db, 'dev', (ask) => Promise.resolve(ask.id));

  expect(asked).toBe(imp.id);
});
