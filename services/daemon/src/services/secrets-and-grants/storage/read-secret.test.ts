import { expect, test } from 'bun:test';
import { openStandaloneSecretTables } from '../../../impd/open-standalone-secret-tables';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedSecret } from '../../../test-utils/platform/seed-secret';
import { seedUnparsableSecretRules } from '../../../test-utils/platform/seed-unparsable-secret-rules';
import { readSecretGeneration } from './read-secret';

test('#readSecretGeneration reads the generation of a secret whose rules are malformed', async () => {
  const ctx = await createTestDatabase();

  const secret = await seedSecret(ctx, {
    name: 'gh',
    kind: 'static',
    rules: [],
    valueFile: 'gh.a1',
  });

  await seedUnparsableSecretRules(ctx, 'gh');

  const storage = await openStandaloneSecretTables(ctx.db);
  const generation = await readSecretGeneration(storage, 'gh');

  expect(generation).toBe(secret.generation);
});

test('#readSecretGeneration returns undefined for a secret that is gone', async () => {
  const ctx = await createTestDatabase();
  const storage = await openStandaloneSecretTables(ctx.db);
  const generation = await readSecretGeneration(storage, 'gone');

  expect(generation).toBeUndefined();
});
