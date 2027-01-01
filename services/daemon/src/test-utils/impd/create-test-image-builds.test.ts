import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImageOpEvent } from '@impz/api';
import { runCommand } from '@impz/process-bun';
import { buildStubImageBuilder } from '@impz/testing/stand-in/images/build-stub-image-builder';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import { loadConfig } from '../../config';
import { createDiskBudget } from '../../core/files/disk-budget';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { createFilesTar } from '../services/create-files-tar';
import { createImageArtifactDeps } from '../vm/create-image-artifact-deps';
import { createTestImageBuilds } from './create-test-image-builds';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'test-image-builds-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const db = await openMigratedCopy(Date.now);

  stack.defer(() => db.destroy());

  const storage = createXfsBackend({ run: runCommand, now: Date.now, dataDir });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(dataDir, { hello: 'hi' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...createImageArtifactDeps({ db, storage, now: () => 5000 }),
    config: loadConfig({ IMP_DATA_DIR: dataDir }),
    db,
    storage,
    diskBudget: createDiskBudget({
      storage: { readUsage: () => Promise.resolve({ usedBytes: 0, availableBytes: 1024 ** 4 }) },
      reserveBytes: null,
    }),
    createBuilders: () => builder.builders,
    clock: { now: () => 5000 },
  });

  return { dataDir, images };
}

test('it builds a folder of the host', async () => {
  const ctx = await setupTest();

  const contextDir = join(ctx.dataDir, 'context');

  await mkdir(contextDir);
  await writeFile(join(contextDir, 'Dockerfile'), 'FROM scratch\n');

  const image = await ctx.images.runImageBuild(contextDir, 'web');

  expect(image).toMatchObject({ name: 'web', ref: 'imp/web:latest' });
});

test('it streams a build of a folder of the host, and hands over each event', async () => {
  const ctx = await setupTest();

  const contextDir = join(ctx.dataDir, 'context');

  await mkdir(contextDir);
  await writeFile(join(contextDir, 'Dockerfile'), 'FROM scratch\n');

  const events: ImageOpEvent[] = [];

  const image = await ctx.images.streamImageBuild(contextDir, 'web', {
    onEvent: (event) => {
      events.push(event);
    },
  });

  expect(image.name).toBe('web');
  expect(events.at(0)).toMatchObject({ type: 'progress', phase: 'pack' });
  expect(events.at(-1)).toMatchObject({ type: 'image', image: { name: 'web' } });
});

test('it uploads a tar and builds it, and lists no build once it ended', async () => {
  const ctx = await setupTest();

  const tarPath = join(ctx.dataDir, 'context.tar');

  await Bun.write(tarPath, createFilesTar(ctx.dataDir, { Dockerfile: 'FROM scratch\n' }));

  const image = await ctx.images.runContextBuild(tarPath, 'web', undefined, {});
  const runs = await ctx.images.listBuildRuns();

  expect(image.name).toBe('web');
  expect(runs).toStrictEqual([]);
});

test('it rejects with the code of a refused build', async () => {
  const ctx = await setupTest();

  const building = ctx.images.runImageBuild(join(ctx.dataDir, 'missing'), 'web');

  await expect(building).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});
