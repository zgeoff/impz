import { expect, test } from 'bun:test';
import { createTestDatabase } from '../platform/create-test-database';
import { seedSecret } from '../platform/seed-secret';
import { readStoredSecret } from './read-stored-secret';

test('it reads the secret of that name as its row holds it', async () => {
  const ctx = await createTestDatabase();

  const secret = await seedSecret(ctx, {
    name: 'gh',
    kind: 'static',
    rules: [],
    valueFile: 'gh.a1',
  });

  const stored = await readStoredSecret(ctx.db, 'gh');

  expect(stored).toStrictEqual(secret);
});

test('it returns undefined for a name that no secret has', async () => {
  const ctx = await createTestDatabase();
  const stored = await readStoredSecret(ctx.db, 'gone');

  expect(stored).toBeUndefined();
});
