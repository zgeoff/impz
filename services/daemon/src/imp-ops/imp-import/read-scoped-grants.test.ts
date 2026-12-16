import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readSecret, upsertSecret } from '../../platform/db/create-checked-grant';
import { writeGrant } from '../../platform/db/write-grant';
import { seedSecret } from '../../test-utils/platform/seed-secret';
import { readScopedGrants } from './read-scoped-grants';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('base');

  const imp = await harness.client.imps.create({ name: 'dev' });

  const githubApp = { clientId: 'Iv1.fakeclient', installationId: '4242' };

  await seedSecret(harness, {
    name: 'app',
    kind: 'github-app',
    rules: [],
    githubApp,
    valueFile: 'app-1',
  });

  const secret = await readSecret(harness.db, 'app');

  invariant(secret);

  await writeGrant(harness.db, imp.id, secret, {
    filter: undefined,
    scope: { kind: 'github-app', repositories: ['widgets'] },
    repoPins: [{ name: 'widgets', id: 1000 }],
  });

  const rebind = () =>
    upsertSecret(
      harness.db,
      {
        name: 'app',
        kind: 'github-app',
        rules: [],
        githubApp: { ...githubApp, installationId: '9999' },
        valueFile: 'app-2',
      },
      true,
    );

  return { db: harness.db, impId: imp.id, rebind };
}

test('it reads a scoped grant with the binding of its secret and the repo IDs it has seen', async () => {
  const ctx = await setupTest();
  const scoped = await readScopedGrants(ctx.db, ctx.impId);

  expect(scoped).toStrictEqual([
    {
      secret: 'app',
      filter: null,
      scope: { kind: 'github-app', repositories: ['widgets'] },
      clientId: 'Iv1.fakeclient',
      installationId: '4242',
      permissions: null,
      repoPins: [{ name: 'widgets', id: 1000 }],
    },
  ]);
});

test('it reads no grant of a secret that was rebound', async () => {
  const ctx = await setupTest();

  await ctx.rebind();

  const scoped = await readScopedGrants(ctx.db, ctx.impId);

  expect(scoped).toStrictEqual([]);
});
