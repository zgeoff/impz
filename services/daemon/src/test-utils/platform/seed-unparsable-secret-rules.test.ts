import { expect, test } from 'bun:test';
import { openStandaloneSecretTables } from '../../impd/open-standalone-secret-tables';
import { listSecretRows } from '../../services/secrets-and-grants/storage/list-secrets';
import { createTestDatabase } from './create-test-database';
import { seedSecret } from './seed-secret';
import { seedUnparsableSecretRules } from './seed-unparsable-secret-rules';

test('it leaves the rules of the secret as text that is no JSON', async () => {
  const ctx = await createTestDatabase();

  await seedSecret(ctx, { name: 'npm', kind: 'static', rules: [], valueFile: 'npm' });
  await seedUnparsableSecretRules(ctx, 'npm');

  const storage = await openStandaloneSecretTables(ctx.db);
  const rows = await listSecretRows(storage);

  expect(rows.map((row) => row.rules)).toStrictEqual(['not json']);
});
