import { expect, test } from 'bun:test';
import { openStandaloneSecretTables } from '../../impd/open-standalone-secret-tables';
import { createImp } from '../../platform/db/list-imps';
import { readCopiedGrants } from '../../services/secrets-and-grants/grants/read-copied-grants';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createTestDatabase } from '../platform/create-test-database';
import { seedSecret } from '../platform/seed-secret';
import { seedUncheckedGrant } from './seed-unchecked-grant';

test('it stores a grant with the repository IDs that a mint pinned', async () => {
  const ctx = await createTestDatabase();
  const imp = await createImp(ctx.db, buildMockNewImp());

  await seedSecret(ctx, {
    name: 'gh',
    kind: 'github-app',
    rules: [],
    valueFile: 'gh',
    githubApp: { clientId: 'Iv1.fakeclient' },
  });

  await seedUncheckedGrant(ctx, imp.name, 'gh', {
    filter: null,
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
    repoPins: [{ name: 'widgets', id: 7 }],
  });

  const storage = await openStandaloneSecretTables(ctx.db);
  const copied = await readCopiedGrants(storage, imp.id);

  expect(copied.scopedGrants).toStrictEqual([
    {
      secret: 'gh',
      filter: null,
      scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
      clientId: 'Iv1.fakeclient',
      permissions: null,
      repoPins: [{ name: 'widgets', id: 7 }],
    },
  ]);
});
