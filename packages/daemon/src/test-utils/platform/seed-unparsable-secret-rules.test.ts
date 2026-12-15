import { expect, test } from 'bun:test';
import { createSecret, listSecretRows } from '../../platform/db/create-checked-grant';
import { createTestDatabase } from './create-test-database';
import { seedUnparsableSecretRules } from './seed-unparsable-secret-rules';

test('it leaves the rules of the secret as text that is no JSON', async () => {
  const ctx = await createTestDatabase();

  await createSecret(
    ctx.db,
    { name: 'npm', kind: 'static', rules: [], valueFile: 'npm' },
    Date.now(),
  );

  await seedUnparsableSecretRules(ctx, 'npm');

  const rows = await listSecretRows(ctx.db);

  expect(rows.map((row) => row.rules)).toStrictEqual(['not json']);
});
