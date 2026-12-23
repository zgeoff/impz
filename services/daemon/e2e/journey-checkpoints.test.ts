import { expect, onTestFinished, test } from 'bun:test';
import { checkLimit } from '@impz/e2e-harness/check-limit';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { readImpdLoggedMs } from '@impz/e2e-harness/instance';
import {
  probeCheckpointStorage,
  writeCrossFiles,
} from '@impz/e2e-harness/probe-checkpoint-storage';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  createInstanceClient,
  listCheckpoints,
  readState,
  requireImp,
  runImp,
  runInImp,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import {
  holdImp,
  readGuestFile,
  waitForExec,
  writeGuestFile,
} from '@impz/e2e-harness/wait-for-exec';
import { writeMetric } from '@impz/e2e-harness/write-metric';
import invariant from 'tiny-invariant';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  return { prefix: getSuitePrefix('checkpoints'), stack, client };
}

test('it restores the disk of a running imp from its checkpoint, within the limit', async () => {
  const ctx = await setupTest();

  const source = `${ctx.prefix}run`;

  await runImp('new', source, '--image', resolveImageName('e2e-tiny'), '--memory', '512');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, source));

  await waitForExec(source);
  await holdImp(source);
  await writeGuestFile(source, '/root/f', 'v1');

  const checkpointStarted = Date.now();

  await runImp('checkpoint', source, 'cp1');

  writeMetric('checkpointMs', Date.now() - checkpointStarted);

  const [cp1] = await listCheckpoints(source);

  invariant(cp1);

  const impdMs = await readImpdLoggedMs(`imp=${source} checkpoint ${cp1.id} in`);

  invariant(impdMs !== null);
  checkLimit('checkpoint (impd)', impdMs, config.maxCheckpointMs);

  const row = await requireImp(source);
  const hasDisk = await probeCheckpointStorage(row.id, cp1.id);

  expect(cp1.label).toBe('cp1');
  expect(hasDisk).toBeTrue();

  await writeGuestFile(source, '/root/f', 'v2');
  await writeGuestFile(source, '/root/g', 'later');

  const restoreStarted = Date.now();

  await runImp('restore', source, 'cp1');
  await waitForExec(source);

  writeMetric('restoreMs', Date.now() - restoreStarted);

  const state = await readState(source);
  const restored = await readGuestFile(source, '/root/f');
  const later = await readGuestFile(source, '/root/g');

  expect(state).toBe('running');
  expect(restored).toBe('v1');
  expect(later).toBe('none');
});

test('it makes a fork from a checkpoint and a fork from the live disk independent imps, which outlive their source', async () => {
  const ctx = await setupTest();

  const source = `${ctx.prefix}src`;
  const fromCheckpoint = `${ctx.prefix}fork-cp`;
  const fromLive = `${ctx.prefix}fork-live`;

  await runImp('new', source, '--image', resolveImageName('e2e-tiny'), '--memory', '512');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, source));

  await waitForExec(source);
  await holdImp(source);
  await writeGuestFile(source, '/root/f', 'v1');
  await runImp('checkpoint', source, 'cp1');
  await writeGuestFile(source, '/root/f', 'v2');

  const checkpointForkStarted = Date.now();

  await runImp('fork', source, fromCheckpoint, '--from', 'cp1');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, fromCheckpoint));

  await waitForExec(fromCheckpoint);

  writeMetric('forkCheckpointMs', Date.now() - checkpointForkStarted);

  await holdImp(fromCheckpoint);

  const forked = await readGuestFile(fromCheckpoint, '/root/f');
  const unchanged = await readGuestFile(source, '/root/f');
  const sourceAndCheckpointFork = await writeCrossFiles(source, fromCheckpoint, 'cp');

  expect(forked).toBe('v1');
  expect(unchanged).toBe('v2');
  expect(sourceAndCheckpointFork.seenInA).toBe('none');
  expect(sourceAndCheckpointFork.seenInB).toBe('none');
  expect(sourceAndCheckpointFork.ownInB).toBe('b');

  const liveForkStarted = Date.now();

  await runImp('fork', source, fromLive);

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, fromLive));

  await waitForExec(fromLive);

  writeMetric('forkLiveMs', Date.now() - liveForkStarted);

  await holdImp(fromLive);

  const fork = await requireImp(fromLive);
  const sourceRow = await requireImp(source);
  const hostname = await runInImp(fromLive, 'hostname');
  const forkCheckpoints = await listCheckpoints(fromLive);
  const live = await readGuestFile(fromLive, '/root/f');
  const earlier = await readGuestFile(fromLive, '/root/only-cp-a');
  const sourceAndLiveFork = await writeCrossFiles(source, fromLive, 'live');
  const theForks = await writeCrossFiles(fromLive, fromCheckpoint, 'forks');

  expect(fork.state).toBe('running');
  expect(fork.id).not.toBe(sourceRow.id);
  expect(hostname).toBe(fromLive);
  expect(forkCheckpoints).toBeEmpty();
  expect(live).toBe('v2');
  expect(earlier).toBe('a');
  expect(sourceAndLiveFork.seenInA).toBe('none');
  expect(sourceAndLiveFork.seenInB).toBe('none');
  expect(sourceAndLiveFork.ownInB).toBe('b');
  expect(theForks.seenInA).toBe('none');
  expect(theForks.seenInB).toBe('none');
  expect(theForks.ownInB).toBe('b');

  await runImp('rm', source);

  const outlived = await readGuestFile(fromCheckpoint, '/root/f');

  expect(outlived).toBe('v1');
});
