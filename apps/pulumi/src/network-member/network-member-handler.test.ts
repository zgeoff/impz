import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { buildUrn } from '../test-utils/build-urn';
import { startTestProvider } from '../test-utils/start-test-provider';

async function setupTest() {
  const started = await startTestProvider();

  onTestFinished(started.impd.stop);

  await started.provider.configure({ url: started.impd.url });
  await started.impd.seedImage('base');

  await createReadyImp(started.impd.client, { name: 'worker', image: 'base' });

  await started.impd.client.networks.create({ name: 'backend' });

  return { ...started, urn: buildUrn('NetworkMember', 'worker-backend') };
}

test('it joins the imp to the network', async () => {
  const ctx = await setupTest();
  const created = await ctx.provider.create(ctx.urn, { network: 'backend', imp: 'worker' });
  const networks = await ctx.impd.client.networks.list();

  expect(created).toStrictEqual({
    id: 'backend/worker',
    outs: { network: 'backend', imp: 'worker' },
  });

  expect(networks[0]?.imps).toStrictEqual(['worker']);
});

test('it fails a create for an imp that does not exist, with the code of impd', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.provider.create(ctx.urn, { network: 'backend', imp: 'missing' }),
  ).rejects.toThrow('networks.join with NOT_FOUND');
});

test('it replaces a member whose network or imp changes', async () => {
  const ctx = await setupTest();

  const otherNetwork = await ctx.provider.diff(
    'backend/worker',
    ctx.urn,
    { network: 'backend', imp: 'worker' },
    {
      network: 'other',
      imp: 'worker',
    },
  );

  const otherImp = await ctx.provider.diff(
    'backend/worker',
    ctx.urn,
    { network: 'backend', imp: 'worker' },
    {
      network: 'backend',
      imp: 'builder',
    },
  );

  expect(otherNetwork.replaces).toStrictEqual(['network']);
  expect(otherImp.replaces).toStrictEqual(['imp']);
});

test('it reports a member that left outside pulumi, or whose network is gone, as gone', async () => {
  const ctx = await setupTest();

  await ctx.provider.create(ctx.urn, { network: 'backend', imp: 'worker' });
  await ctx.impd.client.networks.leave({ network: 'backend', name: 'worker' });

  const left = await ctx.provider.read('backend/worker', ctx.urn, {
    network: 'backend',
    imp: 'worker',
  });

  await ctx.impd.client.networks.remove({ name: 'backend' });

  const noNetwork = await ctx.provider.read('backend/worker', ctx.urn, {
    network: 'backend',
    imp: 'worker',
  });

  expect(left.id).toBe('');
  expect(noNetwork.id).toBe('');
});

test('it reads a member that pulumi import adopts', async () => {
  const ctx = await setupTest();

  await ctx.impd.client.networks.join({ network: 'backend', name: 'worker' });

  const read = await ctx.provider.read('backend/worker', ctx.urn, {});

  expect(read.props).toStrictEqual({ network: 'backend', imp: 'worker' });
});

test('it removes the member, and succeeds when it or its network is gone', async () => {
  const ctx = await setupTest();

  await ctx.provider.create(ctx.urn, { network: 'backend', imp: 'worker' });
  await ctx.provider.delete('backend/worker', ctx.urn, { network: 'backend', imp: 'worker' });

  const networks = await ctx.impd.client.networks.list();

  expect(networks[0]?.imps).toStrictEqual([]);

  await expect(
    ctx.provider.delete('backend/worker', ctx.urn, { network: 'backend', imp: 'worker' }),
  ).resolves.toBeUndefined();

  await expect(
    ctx.provider.delete('missing/worker', ctx.urn, { network: 'backend', imp: 'worker' }),
  ).resolves.toBeUndefined();
});

test('it refuses an ID that is not <network>/<imp>', async () => {
  const ctx = await setupTest();

  await expect(ctx.provider.read('backend', ctx.urn, {})).rejects.toThrow('<network>/<imp>');
});
