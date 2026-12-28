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
  runShellInImp,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import {
  holdImp,
  readGuestFile,
  readGuestIdentity,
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

  await runImp(
    'create',
    source,
    '--image',
    resolveImageName('e2e-tiny'),
    '--memory',
    '512',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, source));

  await waitForExec(source);
  await holdImp(source);
  await writeGuestFile(source, '/root/f', 'v1');

  const checkpointStarted = Date.now();

  await runImp('checkpoints', 'create', source, 'cp1', '--human');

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

  await runImp('checkpoints', 'restore', source, 'cp1', '--human');
  await waitForExec(source);

  writeMetric('restoreMs', Date.now() - restoreStarted);

  const state = await readState(source);
  const restored = await readGuestFile(source, '/root/f');
  const later = await readGuestFile(source, '/root/g');

  expect(state).toBe('running');
  expect(restored).toBe('v1');
  expect(later).toBe('none');
});

test('it restores synced bytes and keeps the same imp’s machine ID and SSH host key', async () => {
  const ctx = await setupTest();

  const name = `${ctx.prefix}identity`;
  const machineId = 'cd695fed45c94fa8ac9db520364110c8';

  await runImp(
    'create',
    name,
    '--image',
    resolveImageName('e2e-git'),
    '--memory',
    '512',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await waitForExec(name);
  await holdImp(name);

  await runShellInImp(
    name,
    `echo ${machineId} | sudo tee /etc/machine-id >/dev/null && sudo ssh-keygen -A >/dev/null`,
  );

  const identity = await readGuestIdentity(name);

  await writeGuestFile(name, '/home/dev/note', 'early');
  await runImp('checkpoints', 'create', name, 'settled', '--human');
  await writeGuestFile(name, '/home/dev/note', 'late');

  const changed = await readGuestFile(name, '/home/dev/note');

  await runImp('checkpoints', 'restore', name, 'settled', '--human');
  await waitForExec(name);

  const restored = await readGuestFile(name, '/home/dev/note');
  const after = await readGuestIdentity(name);

  expect(identity).toStrictEqual({ machineId, hostKey: expect.stringMatching(/^SHA256:.+/u) });

  expect({ changed, restored, after }).toStrictEqual({
    changed: 'late',
    restored: 'early',
    after: identity,
  });
});

test('it makes a fork from a checkpoint and a fork from the live disk independent imps with their own identity, which outlive their source', async () => {
  const ctx = await setupTest();

  const source = `${ctx.prefix}src`;
  const fromCheckpoint = `${ctx.prefix}fork-cp`;
  const fromLive = `${ctx.prefix}fork-live`;
  const sourceId = 'fedcba9876543210fedcba9876543210';

  await runImp(
    'create',
    source,
    '--image',
    resolveImageName('e2e-git'),
    '--memory',
    '512',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, source));

  await waitForExec(source);
  await holdImp(source);

  await runShellInImp(
    source,
    `echo ${sourceId} | sudo tee /etc/machine-id >/dev/null && sudo ssh-keygen -A >/dev/null`,
  );

  const sourceIdentity = await readGuestIdentity(source);

  await writeGuestFile(source, '/home/dev/f', 'v1');
  await runImp('checkpoints', 'create', source, 'cp1', '--human');
  await writeGuestFile(source, '/home/dev/f', 'v2');

  const checkpointForkStarted = Date.now();

  await runImp('fork', source, fromCheckpoint, '--from', 'cp1', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, fromCheckpoint));

  await waitForExec(fromCheckpoint);

  writeMetric('forkCheckpointMs', Date.now() - checkpointForkStarted);

  await holdImp(fromCheckpoint);

  const forked = await readGuestFile(fromCheckpoint, '/home/dev/f');
  const unchanged = await readGuestFile(source, '/home/dev/f');
  const sourceAndCheckpointFork = await writeCrossFiles(source, fromCheckpoint, 'cp');

  expect(forked).toBe('v1');
  expect(unchanged).toBe('v2');
  expect(sourceAndCheckpointFork.seenInA).toBe('none');
  expect(sourceAndCheckpointFork.seenInB).toBe('none');
  expect(sourceAndCheckpointFork.ownInB).toBe('b');

  const liveForkStarted = Date.now();

  await runImp('fork', source, fromLive, '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, fromLive));

  await waitForExec(fromLive);

  writeMetric('forkLiveMs', Date.now() - liveForkStarted);

  await holdImp(fromLive);

  const fork = await requireImp(fromLive);
  const sourceRow = await requireImp(source);
  const forkCheckpoints = await listCheckpoints(fromLive);
  const live = await readGuestFile(fromLive, '/home/dev/f');
  const earlier = await readGuestFile(fromLive, '/home/dev/only-cp-a');
  const sourceAndLiveFork = await writeCrossFiles(source, fromLive, 'live');
  const theForks = await writeCrossFiles(fromLive, fromCheckpoint, 'forks');

  expect(fork.state).toBe('running');
  expect(fork.id).not.toBe(sourceRow.id);
  expect(forkCheckpoints).toBeEmpty();
  expect(live).toBe('v2');
  expect(earlier).toBe('a');
  expect(sourceAndLiveFork.seenInA).toBe('none');
  expect(sourceAndLiveFork.seenInB).toBe('none');
  expect(sourceAndLiveFork.ownInB).toBe('b');
  expect(theForks.seenInA).toBe('none');
  expect(theForks.seenInB).toBe('none');
  expect(theForks.ownInB).toBe('b');

  const hostnames = {
    source: await runInImp(source, 'hostname'),
    fromCheckpoint: await runInImp(fromCheckpoint, 'hostname'),
    fromLive: await runInImp(fromLive, 'hostname'),
  };

  const checkpointIdentity = await readGuestIdentity(fromCheckpoint);
  const liveIdentity = await readGuestIdentity(fromLive);

  expect(hostnames).toStrictEqual({ source, fromCheckpoint, fromLive });
  expect(sourceIdentity.machineId).toBe(sourceId);
  expect(sourceIdentity.hostKey).toStartWith('SHA256:');
  expect(checkpointIdentity.machineId).toMatch(/^[\da-f]{32}$/u);
  expect(checkpointIdentity.machineId).not.toBe(sourceId);
  expect(checkpointIdentity.hostKey).toStartWith('SHA256:');
  expect(checkpointIdentity.hostKey).not.toBe(sourceIdentity.hostKey);
  expect(liveIdentity.machineId).toMatch(/^[\da-f]{32}$/u);
  expect(liveIdentity.machineId).not.toBe(sourceId);
  expect(liveIdentity.hostKey).toStartWith('SHA256:');
  expect(liveIdentity.hostKey).not.toBe(sourceIdentity.hostKey);
  expect(liveIdentity.machineId).not.toBe(checkpointIdentity.machineId);
  expect(liveIdentity.hostKey).not.toBe(checkpointIdentity.hostKey);

  await runImp('stop', source, '--human');
  await runImp('start', source, '--human');
  await waitForExec(source);

  const restartedSource = await readGuestIdentity(source);

  expect(restartedSource).toStrictEqual(sourceIdentity);

  await runImp('remove', source, '--human');

  const outlived = await readGuestFile(fromCheckpoint, '/home/dev/f');

  expect(outlived).toBe('v1');
});
