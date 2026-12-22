import { expect, onTestFinished, test } from 'bun:test';
import { buildUrn } from '../test-utils/build-urn';
import { startTestProvider } from '../test-utils/start-test-provider';

async function setupTest() {
  const started = await startTestProvider();

  onTestFinished(started.impd.stop);

  await started.provider.configure({ url: started.impd.url });
  await started.impd.seedImage('base');
  await started.impd.seedImage('next');

  return { ...started, urn: buildUrn('ImageAlias', 'stable') };
}

test('it points the alias at the image, and sends create so impd refuses an alias that exists', async () => {
  const ctx = await setupTest();
  const created = await ctx.provider.create(ctx.urn, { alias: 'stable', image: 'base' });
  const images = await ctx.impd.client.images.list();

  const call = ctx.impd.calls.findLast((entry) => entry.procedure === 'images/alias');

  expect(created).toStrictEqual({ id: 'stable', outs: { alias: 'stable', image: 'base' } });
  expect(images.find((image) => image.name === 'base')?.aliases).toStrictEqual(['stable']);
  expect(call?.input).toStrictEqual({ alias: 'stable', image: 'base', create: true });
});

test('it fails a create when the alias already exists', async () => {
  const ctx = await setupTest();

  await ctx.impd.client.images.alias({ alias: 'stable', image: 'next' });

  await expect(ctx.provider.create(ctx.urn, { alias: 'stable', image: 'base' })).rejects.toThrow(
    'images.alias with CONFLICT',
  );
});

test('it moves the alias to another image in place', async () => {
  const ctx = await setupTest();
  const created = await ctx.provider.create(ctx.urn, { alias: 'stable', image: 'base' });

  const moved = { alias: 'stable', image: 'next' };

  const diff = await ctx.provider.diff('stable', ctx.urn, created.outs, moved);

  await ctx.provider.update('stable', ctx.urn, created.outs, moved);

  const images = await ctx.impd.client.images.list();

  const call = ctx.impd.calls.findLast((entry) => entry.procedure === 'images/alias');

  expect(diff).toStrictEqual({ changes: true, replaces: [], deleteBeforeReplace: true });
  expect(images.find((image) => image.name === 'next')?.aliases).toStrictEqual(['stable']);
  expect(call?.input).toStrictEqual({ alias: 'stable', image: 'next' });
});

test('it replaces an alias whose name changes', async () => {
  const ctx = await setupTest();

  const diff = await ctx.provider.diff(
    'stable',
    ctx.urn,
    { alias: 'stable', image: 'base' },
    { alias: 'latest', image: 'base' },
  );

  expect(diff.replaces).toStrictEqual(['alias']);
});

test('it reads the image that an alias points at, and reports a removed alias as gone', async () => {
  const ctx = await setupTest();
  const created = await ctx.provider.create(ctx.urn, { alias: 'stable', image: 'base' });

  await ctx.impd.client.images.alias({ alias: 'stable', image: 'next' });

  const moved = await ctx.provider.read('stable', ctx.urn, created.outs);

  await ctx.impd.client.images.unalias({ alias: 'stable' });

  const gone = await ctx.provider.read('stable', ctx.urn, created.outs);

  expect(moved.props).toStrictEqual({ alias: 'stable', image: 'next' });
  expect(moved.inputs).toStrictEqual({ alias: 'stable', image: 'next' });
  expect(gone.id).toBe('');
});

test('it reports an alias that was moved outside pulumi as a change to the image of the program', async () => {
  const ctx = await setupTest();
  const created = await ctx.provider.create(ctx.urn, { alias: 'stable', image: 'base' });

  await ctx.impd.client.images.alias({ alias: 'stable', image: 'next' });

  const read = await ctx.provider.read('stable', ctx.urn, created.outs);

  const diff = await ctx.provider.diff('stable', ctx.urn, read.props, {
    alias: 'stable',
    image: 'base',
  });

  expect(read.props).toStrictEqual({ alias: 'stable', image: 'next' });
  expect(read.inputs).toStrictEqual({ alias: 'stable', image: 'next' });
  expect(diff).toStrictEqual({ changes: true, replaces: [], deleteBeforeReplace: true });
});

test('it removes the alias, and succeeds when it is gone', async () => {
  const ctx = await setupTest();

  await ctx.provider.create(ctx.urn, { alias: 'stable', image: 'base' });
  await ctx.provider.delete('stable', ctx.urn, { alias: 'stable', image: 'base' });

  const images = await ctx.impd.client.images.list();

  expect(images.find((image) => image.name === 'base')?.aliases).toStrictEqual([]);

  await expect(
    ctx.provider.delete('stable', ctx.urn, { alias: 'stable', image: 'base' }),
  ).resolves.toBeUndefined();
});
