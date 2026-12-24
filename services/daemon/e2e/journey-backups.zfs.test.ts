import { expect, onTestFinished, test } from 'bun:test';
import {
  readBackupSecrets,
  readBackupStatus,
  wireBackupDrill,
} from '@impz/e2e-harness/backup-drill';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  createInstanceClient,
  listCheckpoints,
  listImps,
  readState,
  runImp,
  runShellInImp,
  tryImp,
} from '@impz/e2e-harness/run-imp';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
import {
  holdImp,
  readGuestFile,
  waitForExec,
  writeGuestFile,
} from '@impz/e2e-harness/wait-for-exec';
import { writeMetric } from '@impz/e2e-harness/write-metric';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const client = await createInstanceClient();

  const secrets = readBackupSecrets();

  return { prefix: getSuitePrefix('backups'), stack, client, secrets };
}

test('it backs up a running imp mid-write, a stopped imp and a checkpoint, adds next to nothing on the next run, and restores one imp with its checkpoint', async () => {
  const ctx = await setupTest();

  const drill = wireBackupDrill(ctx.stack, 'backupPointsSpansMs');
  const image = resolveImageName('e2e-tiny');
  const source = `${ctx.prefix}src`;
  const idle = `${ctx.prefix}idle`;
  const copy = `${ctx.prefix}copy`;

  await drill.resetState();
  await drill.startS3Server(ctx.secrets);

  await runImp('create', source, '--image', image, '--memory', '256', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, source));

  await waitForExec(source);
  await holdImp(source);
  await writeGuestFile(source, '/root/f', 'v1');
  await runImp('checkpoints', 'create', source, 'cp1', '--human');
  await writeGuestFile(source, '/root/f', 'v2');
  await runImp('create', idle, '--image', image, '--memory', '256', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, idle));

  await waitForExec(idle);
  await writeGuestFile(idle, '/root/f', 'idle');
  await runImp('stop', idle, '--human');

  // rate: one line, then a 10 ms pause, so the backup runs while the imp is writing to its disk
  await runShellInImp(
    source,
    'echo \'i=0; while :; do echo "line $i" >> /root/log; i=$((i+1)); sleep 0.01; done\' > /root/writer.sh && setsid sh /root/writer.sh >/dev/null 2>&1 &',
  );

  const firstStarted = Date.now();

  const first = await drill.runBackup();

  writeMetric('backupFirstMs', Date.now() - firstStarted);
  writeMetric('backupFirstImpdMs', first.durationMs);
  writeMetric('backupFirstAddedMiB', Math.round(first.dataAddedBytes / 1_048_576));

  // The bracket keeps pkill from matching the shell that runs it.
  await runShellInImp(source, 'pkill -f "[w]riter.sh" || true');

  expect(first.imps).toContain(source);
  expect(first.imps).toContain(idle);
  expect(first.skipped).toStrictEqual([]);

  const nextStarted = Date.now();

  const next = await drill.runBackup();

  writeMetric('backupNextMs', Date.now() - nextStarted);
  writeMetric('backupNextAddedMiB', Math.round(next.dataAddedBytes / 1_048_576));

  expect(next.dataAddedBytes).toBeLessThan(first.dataAddedBytes / 4);

  const restoreStarted = Date.now();

  await runImp('backups', 'restore', source, '--as', copy, '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, copy));
  writeMetric('backupRestoreMs', Date.now() - restoreStarted);

  const restoredState = await readState(copy);

  expect(restoredState).toBe('stopped');

  await runImp('start', copy, '--human');
  await waitForExec(copy);

  const restoredFile = await readGuestFile(copy, '/root/f');
  const last = await runShellInImp(copy, 'tail -n 1 /root/log');
  const checkpoints = await listCheckpoints(copy);

  expect(restoredFile).toBe('v2');
  expect(last).toMatch(/^line \d+$/v);
  expect(checkpoints.map((checkpoint) => checkpoint.label)).toStrictEqual(['cp1']);

  await runImp('checkpoints', 'restore', copy, 'cp1', '--human');
  await waitForExec(copy);

  const checkpointFile = await readGuestFile(copy, '/root/f');

  expect(checkpointFile).toBe('v1');
});

test('it restores a point that survived the scheduled forget and prune, and finds none before it', async () => {
  const ctx = await setupTest();

  const drill = wireBackupDrill(ctx.stack, 'backupPruneSpansMs');
  const idle = `${ctx.prefix}prune-idle`;
  const survivor = `${ctx.prefix}prune-kept`;

  // impd's scheduled run, and the prune after it, come every 5 s. Each fails
  // until the S3 server answers, so the imp exists before it does: every point a
  // prune follows holds the imp.
  await drill.reboot({ IMP_BACKUP_INTERVAL_S: '5' });

  await runImp(
    'create',
    idle,
    '--image',
    resolveImageName('e2e-tiny'),
    '--memory',
    '256',
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, idle));

  await waitForExec(idle);
  await writeGuestFile(idle, '/root/f', 'idle');
  await runImp('stop', idle, '--human');

  await drill.startS3Server(ctx.secrets);
  await drill.runBackup();

  const before = await readBackupStatus();

  const firstTime = before.points[0]?.time ?? new Date();
  const pruneWaitStarted = Date.now();

  const status = await waitFor(
    'the scheduled prune',
    async () => {
      const current = await readBackupStatus();

      if (current.lastPruneAt === null || current.lastPruneAt < firstTime) {
        throw new Error(`no prune since the first point, last at ${String(current.lastPruneAt)}`);
      }

      return current;
    },
    { timeoutMs: 120_000 },
  );

  writeMetric('backupPruneWaitMs', Date.now() - pruneWaitStarted);
  writeMetric('backupPointsAfterPrune', status.points.length);

  await runImp('backups', 'restore', idle, '--as', survivor, '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, survivor));

  const survivorState = await readState(survivor);

  const early = new Date(firstTime.getTime() - 1000).toISOString();

  const gone = await tryImp([
    'backups',
    'restore',
    idle,
    '--as',
    `${ctx.prefix}prune-early`,
    '--at',
    early,
    '--human',
  ]);

  // Every run so far fell in one hour, so forget keeps only the newest.
  expect(status.points.at(-1)?.imps).toContain(idle);
  expect(survivorState).toBe('stopped');
  expect(gone).toStrictEqual({ exitCode: 1, stdout: '', stderr: expect.toInclude('not found') });
});

test('it refuses to restore every imp of a point while one exists, restores only the missing one with --merge, and restores them all, stopped, once none does', async () => {
  const ctx = await setupTest();

  const drill = wireBackupDrill(ctx.stack, 'backupAllSpansMs');
  const image = resolveImageName('e2e-tiny');
  const running = `${ctx.prefix}all-run`;
  const idle = `${ctx.prefix}all-idle`;

  // A restore of every imp needs a host with no imp but this test's, and under --keep the
  // file's other tests leave theirs.
  const leftovers = await listImps();

  await Promise.all(
    leftovers
      .filter((row) => row.name.startsWith(ctx.prefix))
      .map((row) => removeImpIfPresent(ctx.client, row.name)),
  );

  await drill.resetState();
  await drill.startS3Server(ctx.secrets);

  await runImp('create', running, '--image', image, '--memory', '256', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, running));

  await waitForExec(running);
  await holdImp(running);
  await writeGuestFile(running, '/root/f', 'running');
  await runImp('create', idle, '--image', image, '--memory', '256', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, idle));

  await waitForExec(idle);
  await writeGuestFile(idle, '/root/f', 'idle');
  await runImp('stop', idle, '--human');

  await drill.runBackup();

  const all = await tryImp(['backups', 'restore', '--all', '--human']);

  await writeGuestFile(running, '/root/f', 'changed since');
  await runImp('remove', idle, '--human');

  const merged = await tryImp(['backups', 'restore', '--all', '--merge', '--human']);
  const mergedState = await readState(idle);
  const keptFile = await readGuestFile(running, '/root/f');

  expect(all).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: expect.toInclude('restore --all --merge'),
  });

  expect(merged).toStrictEqual({
    exitCode: 0,
    stdout: expect.toInclude(idle),
    stderr: expect.toInclude(`1 here already and left as they are (${running})`),
  });

  expect(mergedState).toBe('stopped');
  expect(keptFile).toBe('changed since');

  const status = await readBackupStatus();

  const point = status.points.findLast((candidate) => candidate.imps.includes(running));

  await runImp('remove', running, '--human');
  await runImp('remove', idle, '--human');

  const others = await listImps();

  const result = await tryImp([
    'backups',
    'restore',
    '--all',
    '--at',
    point?.time.toISOString() ?? '',
    '--human',
  ]);

  const states = await Promise.all((point?.imps ?? []).map((name) => readState(name)));
  const restored = await listImps();

  expect(others).toStrictEqual([]);

  expect(result).toStrictEqual({
    exitCode: 0,
    stdout: expect.toBeString(),
    stderr: expect.toInclude('stop the old impd'),
  });

  expect(point?.imps).toContain(idle);
  expect(restored.map((row) => row.name).toSorted()).toStrictEqual(point?.imps.toSorted() ?? []);
  expect(states).toSatisfyAll((state: string) => state === 'stopped');

  await runImp('start', running, '--human');
  await waitForExec(running);

  const runningFile = await readGuestFile(running, '/root/f');

  expect(runningFile).toBe('running');
});
