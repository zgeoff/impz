import { expect, test } from 'bun:test';
import { openStandaloneSecretTables } from '../../../impd/open-standalone-secret-tables';
import { buildMockNewImp } from '../../../test-utils/imps/build-mock-new-imp';
import { createImp } from '../../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { seedSecret } from '../../../test-utils/platform/seed-secret';
import { seedGrant } from '../../../test-utils/services/seed-grant';
import { seedUncheckedGrant } from '../../../test-utils/services/seed-unchecked-grant';
import { upsertSecret } from '../storage/upsert-secret';
import { readCopiedGrants } from './read-copied-grants';

async function setupTest() {
  const database = await createTestDatabase();
  const imp = await createImp(database.db, buildMockNewImp({ name: 'dev' }));
  const storage = await openStandaloneSecretTables(database.db);

  return { ...database, storage, impID: imp.id };
}

test('it reads the grants by secret name, the filtered ones apart from the open ones', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx, { name: 'zeta', kind: 'static', rules: [], valueFile: 'zeta.a1' });
  await seedSecret(ctx, { name: 'npm', kind: 'static', rules: [], valueFile: 'npm.a1' });
  await seedSecret(ctx, { name: 'alpha', kind: 'static', rules: [], valueFile: 'alpha.a1' });
  await seedGrant(ctx, 'dev', 'zeta');
  await seedGrant(ctx, 'dev', 'npm', { filter: { methods: ['GET'] } });
  await seedGrant(ctx, 'dev', 'alpha');

  const copied = await readCopiedGrants(ctx.storage, ctx.impID);

  expect(copied).toStrictEqual({
    grants: ['alpha', 'zeta'],
    filteredGrants: [{ secret: 'npm', filter: { methods: ['GET'] } }],
    scopedGrants: [],
  });
});

test('it reads a scoped grant with the binding of its secret and the repo IDs it has seen', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx, {
    name: 'app',
    kind: 'github-app',
    rules: [],
    githubApp: { clientID: 'Iv1.fakeclient' },
    valueFile: 'app-1',
  });

  await seedUncheckedGrant(ctx, 'dev', 'app', {
    filter: undefined,
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
    repoPins: [{ name: 'octo-org/widgets', id: 1000 }],
  });

  const copied = await readCopiedGrants(ctx.storage, ctx.impID);

  expect(copied).toStrictEqual({
    grants: [],
    filteredGrants: [],
    scopedGrants: [
      {
        secret: 'app',
        filter: null,
        scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
        clientId: 'Iv1.fakeclient',
        permissions: null,
        repoPins: [{ name: 'octo-org/widgets', id: 1000 }],
      },
    ],
  });
});

test('it reads no grant of a secret that was rebound', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx, {
    name: 'app',
    kind: 'github-app',
    rules: [],
    githubApp: { clientID: 'Iv1.fakeclient' },
    valueFile: 'app-1',
  });

  await seedGrant(ctx, 'dev', 'app', {
    scope: { kind: 'github-app', owner: 'octo-org', repositories: ['widgets'] },
  });

  await upsertSecret(
    ctx.storage,
    {
      name: 'app',
      kind: 'github-app',
      rules: [],
      githubApp: { clientID: 'Iv1.otherclient' },
      valueFile: 'app-2',
    },
    true,
  );

  const copied = await readCopiedGrants(ctx.storage, ctx.impID);

  expect(copied).toStrictEqual({ grants: [], filteredGrants: [], scopedGrants: [] });
});
