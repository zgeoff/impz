import { expect, test } from 'bun:test';
import { readSecret } from '../../platform/db/create-checked-grant';
import { createTestDatabase } from './create-test-database';
import { seedSecret } from './seed-secret';
import { seedSecretEnv } from './seed-secret-env';

test('it sets the env names of the secret', async () => {
  const ctx = await createTestDatabase();

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' });
  await seedSecretEnv(ctx, 'gh', ['CUSTOM_TOKEN']);

  const secret = await readSecret(ctx.db, 'gh');

  expect(secret?.env).toStrictEqual(['CUSTOM_TOKEN']);
});
