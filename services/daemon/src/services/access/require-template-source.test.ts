import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toSettledResult } from '@zgeoff/std';
import { createImage } from '../images/storage/create-image';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  // a frozen clock gives every imp and image the same creation time until a test moves it
  return startTestImpd(stack, { frozenClockMs: Date.UTC(2026, 0, 1) });
}

test('it lets a scoped caller copy the template of an imp made at the same moment as the template', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  await ctx.client.templates.create({ imp: 'dev-src', name: 'tpl' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'tpl' });

  await expect(creating).resolves.toMatchObject({ name: 'dev-a' });
});

test('it refuses a scoped caller the template of an imp that another imp replaced at the same moment', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  await ctx.client.templates.create({ imp: 'dev-src', name: 'tpl' });
  await ctx.client.imps.remove({ name: 'dev-src' });

  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'tpl' });

  await expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('it lets a caller limited to a project use a template of an imp in that project', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'src', project: 'shop', image: 'base-1' });

  await ctx.client.templates.create({ imp: 'shop/src', name: 'tpl' });

  const made = await ctx.client.tokens.create({
    name: 'dev',
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const creating = createReadyImp(ctx.buildClient(made.secret), {
    name: 'copy',
    project: 'shop',
    image: 'tpl',
  });

  await expect(creating).resolves.toMatchObject({ name: 'copy', project: 'shop' });
});

test('it refuses a caller limited to another project a template, and names no imp the caller cannot see', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'src', project: 'shop', image: 'base-1' });

  await ctx.client.templates.create({ imp: 'shop/src', name: 'tpl' });

  const made = await ctx.client.tokens.create({
    name: 'dev',
    grants: [{ scope: 'manage', on: { projects: ['blog'] } }],
  });

  const creating = createReadyImp(ctx.buildClient(made.secret), {
    name: 'copy',
    project: 'blog',
    image: 'tpl',
  });

  await expect(creating).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'token dev may not use template tpl: that needs manage on the imp it was made from',
  });
});

test('it gives a stored template with an unknown source to host managers only', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  // an imp with the name that the template still shows
  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  await Bun.write(`${ctx.dataDir}/images/tpl/rootfs.ext4`, 'rootfs');

  await createImage(ctx.db, {
    name: 'tpl',
    ref: 'imp:dev-src',
    digest: 'sha256:tpl',
    sizeBytes: 6,
    source: 'imp',
    sourceImpID: null,
  });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const byImpManager = await toSettledResult(
    createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'tpl' }),
  );

  const byHostManager = await createReadyImp(ctx.client, { name: 'dev-b', image: 'tpl' });

  expect({ byImpManager, byHostManager: byHostManager.name }).toStrictEqual({
    byImpManager: { status: 'rejected', reason: expect.objectContaining({ code: 'FORBIDDEN' }) },
    byHostManager: 'dev-b',
  });
});
