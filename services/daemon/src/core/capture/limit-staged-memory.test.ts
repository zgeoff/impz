import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { buildSleepStageKey } from '../../vm/storage/build-sleep-stage-key';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { limitStagedMemory } from './limit-staged-memory';
import type { MemoryCaptureParams } from './memory-capture-params';

// The files that a capture of the imp `willow` staged, which any user can read
async function setupTest() {
  const dataDir = mkdtempSync(join(tmpdir(), 'imp-staged-memory-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const storage = createXfsBackend({ run: runCommand, dataDir, now: Date.now });
  const stageKey = buildSleepStageKey('willow', 'work-one');

  const state = await storage.openPart(stageKey, 'vmstate');
  const memory = await storage.openPart(stageKey, 'mem');

  mkdirSync(dirname(memory), { recursive: true });
  writeFileSync(state, 'state', { mode: 0o644 });
  writeFileSync(memory, 'memory', { mode: 0o644 });

  const params: MemoryCaptureParams = {
    vmId: 'vm-one',
    impId: 'willow',
    slot: 0,
    cpu: { limit: null, weight: 100 },
    memoryMib: 128,
    jailUid: null,
    base: null,
    pluggedMib: null,
    trigger: 'watchdog',
    meta: {},
  };

  return { dataDir, storage, params, state, memory };
}

test('it leaves the staged memory readable by one user only', async () => {
  const ctx = await setupTest();

  await limitStagedMemory(ctx.storage, { operationID: 'work-one', memory: ctx.params });

  const modes = [ctx.state, ctx.memory].map((path) => statSync(path).mode & 0o777);

  expect(modes).toStrictEqual([0o600, 0o600]);
});

test('it refuses a link in place of the memory, and leaves its target as it was', async () => {
  const ctx = await setupTest();

  const target = join(ctx.dataDir, 'target');

  writeFileSync(target, 'target', { mode: 0o644 });
  rmSync(ctx.memory);
  symlinkSync(target, ctx.memory);

  const limited = limitStagedMemory(ctx.storage, { operationID: 'work-one', memory: ctx.params });

  await expect(limited).rejects.toMatchObject({ code: 'ELOOP' });

  expect(statSync(target).mode & 0o777).toBe(0o644);
});
