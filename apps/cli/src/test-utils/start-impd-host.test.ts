import { expect, onTestFinished, test } from 'bun:test';
import { stat } from 'node:fs/promises';
import { createImpClient } from '@impz/client';
import { buildImagePaths, buildMockNewImage, createImage } from '@impz/daemon/test-utils';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import invariant from 'tiny-invariant';
import { startImpdHost } from './start-impd-host';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return { stack };
}

test('it serves impd on its loopback port to its root token', async () => {
  const ctx = setupTest();

  const host = await startImpdHost(ctx.stack, { env: {} });
  const info = await createImpClient({ url: host.url, token: host.rootToken }).system.info();

  expect(info.impCount).toBe(0);
});

test('it refuses a token other than its root token', async () => {
  const ctx = setupTest();

  const host = await startImpdHost(ctx.stack, { env: {} });

  const reading = createImpClient({ url: host.url, token: 'other-token' }).system.info();

  await expect(reading).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
    cause: { response: { status: 401 } },
  });
});

test('it boots impd on the settings it is given', async () => {
  const ctx = setupTest();

  const host = await startImpdHost(ctx.stack, { env: { IMP_RAM_BUDGET_MIB: '4096' } });
  const info = await host.client.system.info();

  expect(info.ramBudgetMib).toBe(4096);
});

test('it reports the KSM saving the test sets for an awake imp', async () => {
  const ctx = setupTest();

  const host = await startImpdHost(ctx.stack, { env: { IMP_KSM: '1' } });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(host.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(host.db, image);
  await createReadyImp(host.client, { name: 'web', image: 'base' });

  host.ksm.profitMib = 16_000;

  const info = await host.client.system.info();

  invariant(info.ksm);

  expect(info.ksm.headroomMib).toBe(16_000);
});

test('it creates a test image that a new imp boots from', async () => {
  const ctx = setupTest();

  const host = await startImpdHost(ctx.stack, { env: {} });

  await host.createTestImage('base');

  const imp = await createReadyImp(host.client, { name: 'dev' });

  expect(imp.state).toBe('running');
});

test('it closes its listener and removes its data dir with the stack', async () => {
  const ctx = setupTest();

  const host = await startImpdHost(ctx.stack, { env: {} });

  await ctx.stack.disposeAsync();

  // a newer Bun gives a refused connection its errno name
  await expect(fetch(`${host.url}/health`)).rejects.toMatchObject({
    code: expect.toBeOneOf(['ConnectionRefused', 'ECONNREFUSED']),
  });

  await expect(stat(host.dataDir)).rejects.toMatchObject({ code: 'ENOENT' });
});
