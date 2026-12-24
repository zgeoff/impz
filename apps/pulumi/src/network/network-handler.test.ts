import { expect, onTestFinished, test } from 'bun:test';
import { buildUrn } from '../test-utils/build-urn';
import { startTestProvider } from '../test-utils/start-test-provider';
import { UNKNOWN } from '../values';

async function setupTest() {
  const started = await startTestProvider();

  onTestFinished(started.impd.stop);

  await started.provider.configure({ url: started.impd.url });

  return { ...started, urn: buildUrn('Network', 'backend') };
}

test('it creates the network that the program declares', async () => {
  const ctx = await setupTest();
  const created = await ctx.provider.create(ctx.urn, { name: 'backend' });
  const networks = await ctx.impd.client.networks.list();

  expect(created).toStrictEqual({ id: 'backend', outs: { name: 'backend' } });
  expect(networks.map((network) => network.name)).toStrictEqual(['backend']);
});

test('it fails a create that impd refuses with the procedure and the code', async () => {
  const ctx = await setupTest();

  await ctx.provider.create(ctx.urn, { name: 'backend' });

  await expect(ctx.provider.create(ctx.urn, { name: 'backend' })).rejects.toThrow(
    'networks.create with CONFLICT',
  );
});

test('it fails a check of a name that impd would refuse', async () => {
  const ctx = await setupTest();
  const checked = await ctx.provider.check(ctx.urn, {}, { name: 'Not A Name' });

  expect(checked.failures).toMatchObject([{ property: 'name' }]);
});

test('it replaces a network whose name changes, and reports an update for an unknown name', async () => {
  const ctx = await setupTest();

  const same = await ctx.provider.diff(
    'backend',
    ctx.urn,
    { name: 'backend' },
    { name: 'backend' },
  );

  const renamed = await ctx.provider.diff(
    'backend',
    ctx.urn,
    { name: 'backend' },
    { name: 'other' },
  );

  const unknown = await ctx.provider.diff(
    'backend',
    ctx.urn,
    { name: 'backend' },
    { name: UNKNOWN },
  );

  expect(same.changes).toBe(false);
  expect(renamed).toMatchObject({ changes: true, replaces: ['name'] });
  expect(unknown).toMatchObject({ changes: true, replaces: [] });
});

test('it reports a network that was removed outside pulumi as gone', async () => {
  const ctx = await setupTest();
  const created = await ctx.provider.create(ctx.urn, { name: 'backend' });
  const present = await ctx.provider.read('backend', ctx.urn, created.outs);

  await ctx.impd.client.networks.remove({ name: 'backend' });

  const gone = await ctx.provider.read('backend', ctx.urn, created.outs);

  expect(present.props).toStrictEqual({ name: 'backend' });
  expect(gone.id).toBe('');
});

test('it deletes the network, and succeeds when it is gone', async () => {
  const ctx = await setupTest();

  await ctx.provider.create(ctx.urn, { name: 'backend' });
  await ctx.provider.delete('backend', ctx.urn, { name: 'backend' });

  const networks = await ctx.impd.client.networks.list();

  expect(networks).toStrictEqual([]);

  await expect(
    ctx.provider.delete('backend', ctx.urn, { name: 'backend' }),
  ).resolves.toBeUndefined();
});

test('it calls no procedure in a preview of a create', async () => {
  const ctx = await setupTest();

  const before = ctx.impd.calls.length;

  await ctx.provider.create(ctx.urn, { name: 'backend' }, true);

  expect(ctx.impd.calls.length).toBe(before);
});
