import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { buildMockNewImp } from '../../../test-utils/core/build-mock-new-imp';
import { createImp } from '../../../test-utils/platform/create-imp';
import { readImpByName } from '../../rows/list-imps';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  return harness;
}

test('it sends a running imp to error, keeping its handle, when its stop leaves a survivor', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev' });

  const running = await readImpByName(ctx.db, 'dev');

  ctx.fake.queue('stop', 'fail');

  await expect(ctx.client.imps.stop({ name: 'dev' })).rejects.toThrow();

  const imp = await readImpByName(ctx.db, 'dev');

  expect({ state: imp?.state, vmId: imp?.vmId }).toStrictEqual({
    state: 'error',
    vmId: running?.vmId,
  });
});

test('it refuses a stop of an imp that is still being made', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const image = await ctx.images.readImage('ubuntu');

  invariant(image, 'The test made the image.');

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'stuck', imageName: image.name, imageArtifactId: image.id }),
  );

  await expect(ctx.client.imps.stop({ name: 'stuck' })).rejects.toMatchObject({
    code: 'INVALID_STATE',
    data: { state: 'creating', allowed: ['running', 'sleeping', 'error'] },
  });
});
