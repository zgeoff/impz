import { expect, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { readArtifacts } from './read-artifacts';
import { seedLegacySleepFolder } from './seed-legacy-sleep-folder';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const host = await startTestImpd(stack);

  await host.createTestImage('ubuntu');

  return host;
}

test('#seedLegacySleepFolder leaves the memory and its marker in the snapshot folder and no artifact', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  await seedLegacySleepFolder(ctx, created.id);

  const paths = ctx.storage.resolveImpPaths(created.id);

  const artifacts = await readArtifacts(ctx.db);

  const sleeps = artifacts.filter((artifact) => artifact.kind === 'sleep');

  expect({
    files: [paths.vmstate, paths.memFile, paths.snapshotMeta].map((file) => existsSync(file)),
    sleeps: sleeps.length,
  }).toStrictEqual({ files: [true, true, true], sleeps: 0 });
});

test('#seedLegacySleepFolder writes the marker that a wake of an older impd left when it is asked to', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  await seedLegacySleepFolder(ctx, created.id, 'meta.json.loading');

  const paths = ctx.storage.resolveImpPaths(created.id);

  expect({
    isLoading: existsSync(`${paths.snapshotMeta}.loading`),
    isWhole: existsSync(paths.snapshotMeta),
  }).toStrictEqual({ isLoading: true, isWhole: false });
});
