import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readImpByName } from '../../../platform/db/list-imps';
import type { StartedGuest } from './types';

// an impd with one part that writes down each guest it is told of
async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const guests: StartedGuest[] = [];

  const harness = await startTestImpd(stack, {
    boundaries: {
      startParts: [
        {
          name: 'traffic',
          hooks: {
            afterStart: (guest) => {
              guests.push(guest);

              return Promise.resolve();
            },
          },
        },
      ],
    },
  });

  await harness.createTestImage('ubuntu');

  return Object.assign(harness, { guests });
}

test('it tells each part once of the guest of a create', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  expect(ctx.guests).toStrictEqual([{ id: imp.id, name: 'dev', vmId: imp.vmId }]);
});

test('it tells each part once of the guest of a cold start', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  ctx.guests.length = 0;

  await ctx.client.imps.start({ name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  expect(ctx.guests).toStrictEqual([{ id: imp.id, name: 'dev', vmId: imp.vmId }]);
});

test('it tells each part once of the guest of a wake', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.guests.length = 0;

  await ctx.client.imps.wake({ name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  expect(ctx.guests).toStrictEqual([{ id: imp.id, name: 'dev', vmId: imp.vmId }]);
});

test('it tells each part once of the guest of a restore', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  const saved = await ctx.client.checkpoints.create({ name: 'dev' });

  ctx.guests.length = 0;

  await ctx.client.checkpoints.restore({ name: 'dev', checkpoint: saved.id });

  const imp = await readImpByName(ctx.db, 'dev');

  invariant(typeof imp?.vmId === 'string');

  expect(ctx.guests).toStrictEqual([{ id: imp.id, name: 'dev', vmId: imp.vmId }]);
});

test('it tells no part of a guest that keeps running while impd restarts', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  ctx.guests.length = 0;

  await ctx.restartImpd();
  await ctx.imps.waitForLifecycle();

  expect(ctx.guests).toStrictEqual([]);
});
