import { expect, test } from 'bun:test';
import { createSecret, readSecret } from '../../platform/db/create-checked-grant';
import { createTestDatabase } from './create-test-database';
import { seedSecretEnv } from './seed-secret-env';

test('it sets the env names of the secret', async () => {
  const ctx = await createTestDatabase();

  await createSecret(
    ctx.db,
    { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' },
    Date.now(),
  );

  await seedSecretEnv(ctx, 'gh', ['CUSTOM_TOKEN']);

  const secret = await readSecret(ctx.db, 'gh');

  expect(secret?.env).toStrictEqual(['CUSTOM_TOKEN']);
});
