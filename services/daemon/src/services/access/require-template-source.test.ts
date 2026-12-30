import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createImage } from '../../platform/db/create-image';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  // a frozen clock gives every imp and image the same creation time until a test moves it
  return startTestImpd(stack, { frozenClockMs: Date.UTC(2026, 0, 1) });
}

test('#requireTemplateSource lets a scoped caller copy the template of an imp made at the same moment as the template', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  await ctx.client.images.add({ imp: 'dev-src', name: 'tpl' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'tpl' });

  await expect(creating).resolves.toMatchObject({ name: 'dev-a' });
});

test('#requireTemplateSource refuses a scoped caller the template of an imp that another imp replaced at the same moment', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  await ctx.client.images.add({ imp: 'dev-src', name: 'tpl' });
  await ctx.client.imps.remove({ name: 'dev-src' });

  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'tpl' });

  await expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('#requireTemplateSource lets a scoped caller copy a template with no source ID that was made after its imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const source = await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  await Bun.write(`${ctx.dataDir}/images/tpl/rootfs.ext4`, 'rootfs');

  await createImage(
    ctx.db,
    {
      name: 'tpl',
      ref: 'imp:dev-src',
      digest: 'sha256:tpl',
      sizeBytes: 6,
      source: 'imp',
      sourceImp: 'dev-src',
    },
    source.createdAt.getTime() + 1,
  );

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'tpl' });

  await expect(creating).resolves.toMatchObject({ name: 'dev-a' });
});

test('#requireTemplateSource refuses a scoped caller a template with no source ID that was made at the same moment as its imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const source = await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  await Bun.write(`${ctx.dataDir}/images/tpl/rootfs.ext4`, 'rootfs');

  await createImage(
    ctx.db,
    {
      name: 'tpl',
      ref: 'imp:dev-src',
      digest: 'sha256:tpl',
      sizeBytes: 6,
      source: 'imp',
      sourceImp: 'dev-src',
    },
    source.createdAt.getTime(),
  );

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'tpl' });

  await expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('#requireTemplateSource refuses a scoped caller a template with no source ID that was made before its imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const source = await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  await Bun.write(`${ctx.dataDir}/images/tpl/rootfs.ext4`, 'rootfs');

  await createImage(
    ctx.db,
    {
      name: 'tpl',
      ref: 'imp:dev-src',
      digest: 'sha256:tpl',
      sizeBytes: 6,
      source: 'imp',
      sourceImp: 'dev-src',
    },
    source.createdAt.getTime() - 1,
  );

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'tpl' });

  await expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});
