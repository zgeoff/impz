import { expect, onTestFinished, test } from 'bun:test';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { buildPausedMoveSource } from './build-paused-move-source';

async function setupTest() {
  const dataDir = await mkdtemp(join(tmpdir(), 'paused-move-source-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const backend = createXfsBackend({
    run: runCommand,
    now: Date.now,
    dataDir,
    cloneFile: (source, target) => copyFile(source, target),
  });

  return { backend };
}

test('it holds the first move source open until the test lets it go', async () => {
  const ctx = await setupTest();

  const paused = buildPausedMoveSource();
  const storage = paused.wrap(ctx.backend);
  const state = { isOpen: false };

  const openSource = async (): Promise<void> => {
    await storage.openMoveSource([]);

    state.isOpen = true;
  };

  const opening = openSource();

  await paused.opened;

  const isOpenWhilePaused = state.isOpen;

  paused.release();

  await opening;

  expect({ isOpenWhilePaused, isOpen: state.isOpen }).toStrictEqual({
    isOpenWhilePaused: false,
    isOpen: true,
  });
});

test('it opens every later move source at once, and counts each one', async () => {
  const ctx = await setupTest();

  const paused = buildPausedMoveSource();
  const storage = paused.wrap(ctx.backend);

  paused.release();

  await storage.openMoveSource([]);
  await storage.openMoveSource([]);

  expect(paused.countOpens()).toBe(2);
});
