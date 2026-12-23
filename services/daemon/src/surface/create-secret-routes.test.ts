import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readSecret } from '../platform/db/create-checked-grant';
import { writeGrant } from '../platform/db/write-grant';
import { seedProjectImp } from '../test-utils/platform/seed-project-imp';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack);
}

test('#secrets.list names to a caller whose grant covers dev-* only the imps that match, and none of a project imp that shares a name', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev-a', image: 'base' });
  await createReadyImp(ctx.client, { name: 'dev-b', image: 'base' });
  await createReadyImp(ctx.client, { name: 'prod-a', image: 'base' });
  await seedProjectImp(ctx, { name: 'dev-b', project: 'shop' });

  const shop = await seedProjectImp(ctx, { name: 'dev-c', project: 'shop' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-201-0' });
  await ctx.client.grants.add({ name: 'dev-a', secret: 'gh' });
  await ctx.client.grants.add({ name: 'dev-b', secret: 'gh' });
  await ctx.client.grants.add({ name: 'prod-a', secret: 'gh' });

  const secret = await readSecret(ctx.db, 'gh');

  invariant(secret);

  await writeGrant(ctx.db, shop.id, secret, { filter: null, scope: null });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const listed = await ctx.buildClient(made.secret).secrets.list();

  expect(listed).toStrictEqual([
    {
      name: 'gh',
      kind: 'static',
      rules: expect.toBeArray(),
      env: expect.toBeArray(),
      imps: ['dev-a', 'dev-b'],
      createdAt: expect.toBeDate(),
      generation: expect.toBeString(),
    },
  ]);
});
