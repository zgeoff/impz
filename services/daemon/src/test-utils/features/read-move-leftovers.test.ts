import { expect, onTestFinished, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import type { FilesID } from '../../core/tables/types';
import { buildArtifactsDir } from '../../vm/storage/build-imp-paths';
import { NOTHING_LEFT, readMoveLeftovers } from './read-move-leftovers';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const host = await startTestImpd(stack);

  await host.createTestImage('ubuntu');

  await createReadyImp(host.client, { name: 'dev', image: 'ubuntu' });

  return Object.assign(host, { stack });
}

test('it finds nothing on a host whose imp has a checkpoint', async () => {
  const ctx = await setupTest();

  await ctx.client.checkpoints.create({ name: 'dev' });

  const left = await readMoveLeftovers(ctx);

  expect(left).toStrictEqual(NOTHING_LEFT);
});

test('it finds a read of saved files that nobody closed', async () => {
  const ctx = await setupTest();
  const checkpoint = await ctx.client.checkpoints.create({ name: 'dev' });
  const opened = await ctx.impd.files.openFiles([toTagged<FilesID>(checkpoint.id)]);

  ctx.stack.defer(opened.close);

  const left = await readMoveLeftovers(ctx);

  expect(left).toStrictEqual({ ...NOTHING_LEFT, reads: 1, views: 1 });
});

test('it finds stored files that no record names', async () => {
  const ctx = await setupTest();

  await mkdir(join(buildArtifactsDir(ctx.dataDir), 'f-lost'), { recursive: true });

  const left = await readMoveLeftovers(ctx);

  expect(left).toStrictEqual({ ...NOTHING_LEFT, files: ['f-lost'] });
});
