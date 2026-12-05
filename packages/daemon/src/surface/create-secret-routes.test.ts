import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readSecret, writeGrant } from '../platform/db/create-checked-grant';
import { seedProjectImp } from '../test-utils/platform/seed-project-imp';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('base');

  return {
    client: harness.client,
    buildClient: harness.buildClient,
    db: harness.db,
  };
}

test('#secrets.list names to a caller whose grant covers dev-* only the imps that match, and none of a project imp that shares a name', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.create({ name: 'dev-a', image: 'base' });
  await ctx.client.imps.create({ name: 'dev-b', image: 'base' });
  await ctx.client.imps.create({ name: 'prod-a', image: 'base' });

  await seedProjectImp(ctx, { name: 'dev-b', project: 'shop' });

  const shop = await seedProjectImp(ctx, { name: 'dev-c', project: 'shop' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-201-0' });
  await ctx.client.grants.add({ name: 'dev-a', secret: 'gh' });
  await ctx.client.grants.add({ name: 'dev-b', secret: 'gh' });
  await ctx.client.grants.add({ name: 'prod-a', secret: 'gh' });

  const secret = await readSecret(ctx.db, 'gh');

  invariant(secret);

  await writeGrant(ctx.db, shop.id, secret, null);

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const listed = await ctx.buildClient(made.secret).secrets.list();

  expect(listed.map((each) => each.imps)).toStrictEqual([['dev-a', 'dev-b']]);
});
