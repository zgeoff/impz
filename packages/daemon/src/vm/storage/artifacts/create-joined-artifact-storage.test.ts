import { expect, test } from 'bun:test';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { readArtifacts } from '../../../test-utils/vm/read-artifacts';
import { readLiveStorage } from '../read-live-storage';
import { createStorageGate } from '../storage-gate';
import { createJoinedArtifactStorage } from './create-joined-artifact-storage';

async function setupTest() {
  const ctx = await createTestArtifacts();

  const gate = createStorageGate();
  const joined = createJoinedArtifactStorage(ctx.storage, gate);
  const captured = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const renamed = Promise.withResolvers<void>();

  // holds the create between its capture and its commit, as a slow host would
  const storage = {
    ...joined,
    captureArtifactDisk: async (key: string, impId: string) => {
      const sizeBytes = await joined.captureArtifactDisk(key, impId);

      captured.resolve();

      await proceed.promise;

      return sizeBytes;
    },
    renameArtifact: async (from: string, to: string) => {
      await joined.renameArtifact(from, to);

      renamed.resolve();
    },
  };

  return { ...ctx, gate, captured, proceed, renamed, stack: ctx.createStack({ storage }) };
}

test('it keeps the files and the row of a create that commits while a sweep holds the gate', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const creating = ctx.stack.artifacts.createArtifact({
    kind: 'image',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:test',
  });

  await ctx.captured.promise;

  const sweepHolds = Promise.withResolvers<void>();
  const sweepMayEnd = Promise.withResolvers<void>();

  const sweep = ctx.gate.runAlone(async () => {
    const live = await readLiveStorage(ctx.db);

    sweepHolds.resolve();

    await sweepMayEnd.promise;

    return ctx.storage.dropUnnamed(live, { isDryRun: false, isOrphans: true });
  }, 10_000);

  await sweepHolds.promise;

  ctx.proceed.resolve();

  // a rename that skipped the gate finishes within these turns, and the sweep then finds its files
  for (let turn = 0; turn < 50; turn += 1) {
    await Promise.race([ctx.renamed.promise, yieldTurn()]);
  }

  sweepMayEnd.resolve();

  await sweep;

  const result = await creating;

  const created = ctx.requireCreated(result);

  const rows = await readArtifacts(ctx.db);

  expect(rows.map((row) => row.id)).toStrictEqual([created.id]);
  expect(ctx.readStoredNames(created.id)).toStrictEqual(['disk.ext4']);
});
