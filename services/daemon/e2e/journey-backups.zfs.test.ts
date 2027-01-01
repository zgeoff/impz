import { expect, onTestFinished, test } from 'bun:test';
import {
  readBackupSecrets,
  readBackupStatus,
  runBackupProxyControl,
  wireBackupDrill,
  withBackupUploadHeld,
} from '@impz/e2e-harness/backup-drill';
import { config } from '@impz/e2e-harness/config';
import { resolveImageName } from '@impz/e2e-harness/create-missing-images';
import { instance, runCommand, runInContainer } from '@impz/e2e-harness/instance';
import { registerRemoval } from '@impz/e2e-harness/register-removal';
import { removeImpIfPresent } from '@impz/e2e-harness/reset-baseline';
import {
  createInstanceClient,
  listCheckpoints,
  listImps,
  readState,
  requireImp,
  runImp,
  runShellInImp,
  tryImp,
} from '@impz/e2e-harness/run-imp';
import { runSettled } from '@impz/e2e-harness/run-settled';
import { getSuitePrefix } from '@impz/e2e-harness/suites';
import { waitFor } from '@impz/e2e-harness/wait-for';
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

  const secrets = readBackupSecrets();
  const dataDir = '/var/lib/imp';

  const readBackupDiskBytes = async (impID: string): Promise<number> => {
    const projection = `${dataDir}/backup/tree/imps/${impID}/disk`;

    const result = await runInContainer([
      'sh',
      '-ec',
      `dataset=$(findmnt -n -o SOURCE --mountpoint "$1")
        awk -v dataset="$dataset" '
          $1 == "dataset_name" { current = $3 }
          $1 == "nread" && current == dataset { print $3; found = 1; exit }
          END { if (!found) exit 1 }
        ' /proc/spl/kstat/zfs/"\${dataset%%/*}"/objset-*`,
      'sh',
      projection,
    ]);

    if (result.exitCode !== 0 || !/^\d+$/u.test(result.stdout.trim())) {
      throw new Error(`No read counter for ${projection}: ${result.stderr}`);
    }

    return Number(result.stdout.trim());
  };

  return {
    prefix: getSuitePrefix('backups'),
    stack,
    client,
    secrets,
    dataDir,
    readBackupDiskBytes,
  };
}

test('it reuses a stopped disk and uploads a changed running disk and checkpoint despite cleanup and retention refusal', async () => {
  const ctx = await setupTest();

  const drill = wireBackupDrill(ctx.stack, 'backupPointsSpansMs');
  const image = resolveImageName('e2e-tiny');
  const source = `${ctx.prefix}src`;
  const idle = `${ctx.prefix}idle`;
  const copy = `${ctx.prefix}copy`;
  const marker = '/backup-marker';
  const orphan = `${ctx.prefix}orphan`;
  const orphanDir = `${ctx.dataDir}/imps/${orphan}`;

  await drill.resetState();
  await drill.startS3Server(ctx.secrets, { isObserved: true });

  await runImp('create', source, '--image', image, '--memory', '256', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, source));

  await waitForExec(source);
  await holdImp(source);
  await writeGuestFile(source, marker, 'v1');

  const made = await ctx.client.checkpoints.create({
    name: source,
    label: 'cp1',
    waitSeconds: 25,
  });

  const originalCheckpoint = made.result;

  invariant(originalCheckpoint, 'The checkpoint outlasted the wait');

  await writeGuestFile(source, marker, 'v2');
  await runImp('create', idle, '--image', image, '--memory', '256', '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, idle));

  await waitForExec(idle);
  await writeGuestFile(idle, '/root/f', 'idle');
  await runImp('stop', idle, '--human');

  const idleImp = await requireImp(idle);
  const sourceImp = await requireImp(source);

  // rate: one line, then a 10 ms pause, so the backup runs while the imp is writing to its disk
  await runShellInImp(
    source,
    'echo \'i=0; while :; do echo "line $i" >> /root/log; i=$((i+1)); sleep 0.01; done\' > /root/writer.sh && setsid sh /root/writer.sh >/dev/null 2>&1 &',
  );

  const firstStarted = Date.now();

  const firstUpload = await withBackupUploadHeld(drill.runBackup, () =>
    ctx.readBackupDiskBytes(idleImp.id),
  );

  const first = firstUpload.run;

  writeMetric('backupFirstMs', Date.now() - firstStarted);
  writeMetric('backupFirstImpdMs', first.durationMs);
  writeMetric('backupFirstAddedMiB', Math.round(first.dataAddedBytes / 1_048_576));

  // The bracket keeps pkill from matching the shell that runs it.
  await runShellInImp(source, 'pkill -f "[w]riter.sh" || true');
  await writeGuestFile(source, marker, 'v3');

  expect(first.imps).toContain(source);
  expect(first.imps).toContain(idle);
  expect(first.skipped).toStrictEqual([]);

  const madeOrphan = await runInContainer(['mkdir', orphanDir]);

  expect(madeOrphan.exitCode, madeOrphan.stderr).toBe(0);

  ctx.stack.defer(async () => {
    await runInContainer(['rmdir', orphanDir]);
  });

  const nextStarted = Date.now();

  await runBackupProxyControl('deny-retention');

  const nextUpload = await withBackupUploadHeld(drill.runBackup, async () => {
    await ctx.client.checkpoints.remove({ name: source, checkpoint: 'cp1' });

    const cleanup = await ctx.client.system.gc({ waitSeconds: 25 });

    const heldCheckpoint = await runInContainer([
      'sqlite3',
      '-readonly',
      '-cmd',
      '.timeout 2000',
      `${ctx.dataDir}/db/imp.sqlite`,
      `SELECT artifacts.state, file_holds.holder FROM artifacts
       JOIN file_holds ON file_holds.artifact_id=artifacts.id
       WHERE artifacts.id='${originalCheckpoint.id.replaceAll("'", "''")}' ORDER BY file_holds.holder`,
    ]);

    const [idleReadBytes, sourceReadBytes] = await Promise.all([
      ctx.readBackupDiskBytes(idleImp.id),
      ctx.readBackupDiskBytes(sourceImp.id),
    ]);

    return { cleanup, heldCheckpoint, idleReadBytes, sourceReadBytes };
  });

  const next = nextUpload.run;

  writeMetric('backupNextMs', Date.now() - nextStarted);
  writeMetric('backupNextAddedMiB', Math.round(next.dataAddedBytes / 1_048_576));

  const rejectedRetention = await runBackupProxyControl('status');
  const points = await readBackupStatus();

  const refusal = rejectedRetention.refusal;

  invariant(refusal, 'The repository did not refuse the manual backup’s retention');

  expect(nextUpload.observed.cleanup.result?.dropped).toContainEqual({ kind: 'imp', id: orphan });

  expect(nextUpload.observed.heldCheckpoint).toMatchObject({
    exitCode: 0,
    stdout: 'ready|backup:run\n',
    stderr: '',
  });

  expect(firstUpload.observed).toBeGreaterThan(0);
  expect(nextUpload.observed.idleReadBytes).toBe(0);
  expect(nextUpload.observed.sourceReadBytes).toBeGreaterThan(0);
  expect(next.dataAddedBytes).toBeLessThan(first.dataAddedBytes / 4);
  expect(next.warning).toBe('Could not apply backup retention. See the daemon log for details.');

  expect(refusal).toStrictEqual({
    snapshotID: expect.toStartWith(next.snapshotId),
    committedSnapshotID: refusal.snapshotID,
    atMs: expect.any(Number),
  });

  expect(points.points.map((point) => point.id)).toStrictEqual([
    expect.toStartWith(first.snapshotId),
    refusal.snapshotID,
  ]);

  const restoreStarted = Date.now();

  await runImp('backups', 'restore', source, '--as', copy, '--human');

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, copy));
  writeMetric('backupRestoreMs', Date.now() - restoreStarted);

  const restoredState = await readState(copy);

  expect(restoredState).toBe('stopped');

  await runImp('start', copy, '--human');
  await waitForExec(copy);

  const restoredFile = await readGuestFile(copy, marker);
  const last = await runShellInImp(copy, 'tail -n 1 /root/log');
  const checkpoints = await listCheckpoints(copy);

  expect(restoredFile).toBe('v3');
  expect(last).toMatch(/^line \d+$/v);
  expect(checkpoints.map((checkpoint) => checkpoint.label)).toStrictEqual(['cp1']);

  await runImp('checkpoints', 'restore', copy, 'cp1', '--human');
  await waitForExec(copy);

  const checkpointFile = await readGuestFile(copy, marker);

  expect(checkpointFile).toBe('v1');

  // a file in the guest's RAM comes back only when the restored imp slept with its memory
  await writeGuestFile(copy, '/dev/shm/mark', 'kept');
  await runImp('sleep', copy, '--human');

  const mark = await readGuestFile(copy, '/dev/shm/mark');

  expect(mark).toBe('kept');
});

test('it reads nothing of a sleeping imp the second time', async () => {
  const ctx = await setupTest();

  const drill = wireBackupDrill(ctx.stack, 'backupAsleepSpansMs');
  const name = `${ctx.prefix}asleep`;

  await drill.resetState();

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, name));

  await runSettled([
    async () => {
      await runImp(
        'create',
        name,
        '--image',
        resolveImageName('e2e-tiny'),
        '--memory',
        '256',
        '--human',
      );

      await waitForExec(name);
      await writeGuestFile(name, '/asleep', 'yes');
      await runImp('sleep', name, '--human');
    },
    () => drill.startS3Server(ctx.secrets, { isObserved: true }),
  ]);

  const imp = await requireImp(name);
  const first = await withBackupUploadHeld(drill.runBackup, () => ctx.readBackupDiskBytes(imp.id));
  const second = await withBackupUploadHeld(drill.runBackup, () => ctx.readBackupDiskBytes(imp.id));
  const state = await readState(name);

  expect(first.run.imps).toContain(name);
  expect(first.observed).toBeGreaterThan(0);
  expect(second.run.imps).toContain(name);
  expect(second.observed).toBe(0);
  expect(state).toBe('sleeping');
});

test('it keeps a scheduled upload and prunes despite retention refusal, then forgets and restores when deletion resumes', async () => {
  const ctx = await setupTest();

  const drill = wireBackupDrill(ctx.stack, 'backupPruneSpansMs');
  const idle = `${ctx.prefix}prune-idle`;
  const survivor = `${ctx.prefix}prune-kept`;

  // A short scheduler interval would let it seed the repository and prune before the manual run.
  await drill.reboot({ IMP_BACKUP_INTERVAL_S: '2' }, { lastRunAt: new Date(Date.now() + 60_000) });

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, idle));

  // Run one after the other, these steps took about 58 s of the 60 s limit in one CI run and passed
  // it on a slower runner. They share nothing, so the S3 start (about 4.5 s) overlaps the imp's.
  await runSettled([
    async () => {
      await runImp(
        'create',
        idle,
        '--image',
        resolveImageName('e2e-tiny'),
        '--memory',
        '256',
        '--human',
      );

      await waitForExec(idle);
      await writeGuestFile(idle, '/root/f', 'idle');
      await runImp('stop', idle, '--human');
    },
    () => drill.startS3Server(ctx.secrets, { isObserved: true }),
  ]);

  await runBackupProxyControl('deny-retention');

  const seed = await drill.runBackup();
  const initial = await readBackupStatus();

  const [firstPoint] = initial.points;

  invariant(
    firstPoint !== undefined && firstPoint.id.startsWith(seed.snapshotId),
    `Missing first upload ${seed.snapshotId}`,
  );

  expect(firstPoint.imps).toContain(idle);

  const pruneWaitStarted = Date.now();

  const denied = await waitFor(
    'a scheduled upload and prune despite refused deletion',
    async () => {
      const proxy = await runBackupProxyControl('status');

      const refusal = proxy.refusal;

      if (refusal === null || refusal.snapshotID !== refusal.committedSnapshotID) {
        throw new Error('The repository has not refused deletion for a committed upload');
      }

      const current = await readBackupStatus();

      const [oldest] = current.points;
      const point = current.points.find((candidate) => candidate.id === refusal.snapshotID);

      if (
        oldest?.id !== firstPoint.id ||
        point === undefined ||
        point.time <= firstPoint.time ||
        current.lastPruneAt === null ||
        current.lastPruneAt.getTime() <= refusal.atMs
      ) {
        throw new Error('Waiting for the scheduled point, refused deletion and prune');
      }

      return point;
    },
  );

  expect(denied.imps).toContain(idle);

  writeMetric('backupRefusalWaitMs', Date.now() - pruneWaitStarted);

  ctx.stack.defer(async () => {
    await runBackupProxyControl('release');
  });

  await runBackupProxyControl('allow-retention-on-next-upload');

  const recovered = await waitFor('the next scheduled run to forget the old points', async () => {
    const proxy = await runBackupProxyControl('status');

    const retained = proxy.retained;

    if (retained === null || retained.snapshotID !== retained.committedSnapshotID) {
      throw new Error('The repository has not accepted deletion for a committed upload');
    }

    const current = await readBackupStatus();

    const [point] = current.points;

    if (
      current.points.length !== 1 ||
      point?.id !== retained.snapshotID ||
      point.time <= denied.time
    ) {
      throw new Error('Waiting for the scheduled run to leave one restore point');
    }

    return { point, pointsAfterPrune: current.points.length };
  });

  const kept = recovered.point;

  writeMetric('backupPruneWaitMs', Date.now() - pruneWaitStarted);
  writeMetric('backupPointsAfterPrune', recovered.pointsAfterPrune);

  await runBackupProxyControl('release');

  await runImp(
    'backups',
    'restore',
    idle,
    '--as',
    survivor,
    '--at',
    kept.time.toISOString(),
    '--human',
  );

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, survivor));

  const earlyRestoreName = `${ctx.prefix}prune-early`;

  registerRemoval(ctx.stack, config.keep, () => removeImpIfPresent(ctx.client, earlyRestoreName));

  const [survivorState, log, gone] = await runSettled([
    () => readState(survivor),
    () => runCommand(['docker', 'logs', '--since', kept.time.toISOString(), instance.container]),
    () =>
      tryImp([
        'backups',
        'restore',
        idle,
        '--as',
        earlyRestoreName,
        '--at',
        firstPoint.time.toISOString(),
        '--human',
      ]),
  ]);

  // The drill keeps the newest hourly point.
  expect(kept.imps).toContain(idle);
  expect(survivorState).toBe('stopped');
  expect(log.exitCode, log.stderr).toBe(0);

  expect(log.stdout + log.stderr).toContain(
    `imp=${survivor} restored from ${kept.id} (${kept.time.toISOString()})`,
  );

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
