import { expect, test } from 'bun:test';
import { readStoredSecret } from '../services/read-stored-secret';
import { createTestDatabase } from './create-test-database';
import { seedSecret } from './seed-secret';
import { seedSecretEnv } from './seed-secret-env';

test('it sets the env names of the secret', async () => {
  const ctx = await createTestDatabase();

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' });
  await seedSecretEnv(ctx, 'gh', ['CUSTOM_TOKEN']);

  const secret = await readStoredSecret(ctx.db, 'gh');

  expect(secret?.env).toStrictEqual(['CUSTOM_TOKEN']);
});
