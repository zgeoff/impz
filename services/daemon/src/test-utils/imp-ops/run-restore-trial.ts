import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Operation } from '@impz/api';
import { readOperationsOfKind } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import invariant from 'tiny-invariant';
import { RESTORE_KIND } from '../../imps/imps/restore-kind';
import { readDiskHeldArtifactIds } from '../../platform/db/checkpoint-record';
import { readImpByName } from '../../platform/db/list-imps';
import type { CommandRunner } from '../../platform/process/command-runner';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import type { StorageBackend } from '../../vm/storage/storage-backend';
import { createZfsBackend } from '../../vm/storage/zfs/zfs-backend';
import { readBrokenInvariants } from '../imps/read-broken-invariants';
import { buildDeathPoints } from '../platform/build-death-points';
import type { DeathPoint, DeathPoints } from '../platform/build-death-points';
import { buildStubZfs } from '../vm/build-stub-zfs';
import { seedRestorableImp } from './seed-restorable-imp';
import type { RestorableImp } from './seed-restorable-imp';

const ZFS_FAULTS = {
  umount: /^umount /u,
  retire: /^zfs rename \S+ \S+\/retired\//u,
  swap: /^zfs rename \S+\/staging\/op-/u,
} as const;

export interface RestoreTrialInput {
  readonly storage: 'xfs' | 'zfs';
  readonly stateBefore: 'running' | 'sleeping' | 'stopped';

  // what happens at the point: impd dies, a caller cancels, or a caller cancels and impd then dies
  readonly event: 'die' | 'cancel' | 'cancel-die';

  // whether the first boot after the restore starts fails
  readonly isBootFailing: boolean;

  // the point that the event comes at, counted from 1, and past the last one it never comes
  readonly stopAt: number;

  // the point of the restarted impd that it dies at in turn
  readonly stopAgainAt?: number;

  // the one call of the host that fails, the first time the restore makes it
  readonly fault?: 'stop' | 'umount' | 'retire' | 'swap';

  // breaks the storage that a restart gets, to prove that a trial can fail
  readonly breakStorage?: (storage: StorageBackend, dataDir: string) => StorageBackend;
}

export interface RestoreTrial {
  // the point that the event came at, null when the restore ended first
  readonly label: string | null;
  readonly secondLabel: string | null;
  readonly end: string;
  readonly state: string;

  // each way that the imp or the operation does not match the record
  readonly wrong: readonly string[];
}

// Restores a checkpoint of a 1 MiB disk marked A over a 2 MiB disk marked B through impd's API, lets
// the event come at one point, restarts impd if it died, and compares what is left with the record.
export async function runRestoreTrial(input: Readonly<RestoreTrialInput>): Promise<RestoreTrial> {
  await using stack = new AsyncDisposableStack();

  const dataDir = await mkdtemp(join(tmpdir(), 'restore-trial-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const cancel: { run: (point: DeathPoint) => Promise<void> } = { run: () => Promise.resolve() };

  const first = buildDeathPoints({
    stopAt: input.stopAt,
    act: async (point) => {
      if (input.event !== 'die') {
        await cancel.run(point);
      }

      return input.event !== 'cancel';
    },
  });

  const second = buildDeathPoints({
    stopAt: input.stopAgainAt ?? Number.MAX_SAFE_INTEGER,
    act: () => Promise.resolve(true),
  });

  const starts = { count: 0 };
  const pickPoints = (): DeathPoints | undefined => [first, second][starts.count - 1];
  const zfs = buildStubZfs({ root: 'tank/imp', rootDir: dataDir });

  const createStorage = (): StorageBackend => {
    starts.count += 1;

    const points = pickPoints();

    const storage =
      input.storage === 'xfs'
        ? createXfsStorage(dataDir, points)
        : createZfsStorage(dataDir, zfs, points);

    const guarded = points === undefined ? storage : wrapStages(storage, points);

    return starts.count > 1 && input.breakStorage !== undefined
      ? input.breakStorage(guarded, dataDir)
      : guarded;
  };

  const ctx = await startTestImpd(stack, {
    dataDir,
    createStorage,
    wrapDatabase: (db) => pickPoints()?.wrapDatabase(db) ?? db,
  });

  const seeded = await seedRestorableImp(ctx, input.stateBefore);

  cancel.run = async (point) => {
    // a cancel would wait for the transaction, which waits for this, so it can only come after
    if (point.isInTransaction) {
      return;
    }

    const [restore] = await readOperationsOfKind(ctx.db, RESTORE_KIND);

    if (restore === undefined) {
      return;
    }

    await first.runOutside(() => ctx.client.operations.cancel({ id: restore.id }));
  };

  if (input.isBootFailing) {
    ctx.fake.queue('boot', 'fail');
  }

  if (input.fault === 'stop') {
    ctx.fake.queue('stop', 'fail');
  }

  if (input.fault !== undefined && input.fault !== 'stop') {
    const failing = ZFS_FAULTS[input.fault];

    zfs.failOnce((command) => failing.test(command));
  }

  const holds = holdVMCalls(ctx, first);

  first.arm();

  const restoring = ctx.client.checkpoints.startRestore({ name: 'dev', checkpoint: 'v1' });

  ignoreRejection(restoring, 'impd may die before it answers');

  const waitForEnd = (): Promise<Operation | null> =>
    waitFor(async () => {
      const [restore] = await readOperationsOfKind(ctx.db, RESTORE_KIND);

      if (restore === undefined) {
        return null;
      }

      invariant(restore.endedAt !== null, 'the restore is still open');

      return ctx.client.operations.get({ id: restore.id });
    });

  const waitForLive = async (): Promise<string> => {
    const started = await restoring;

    await waitFor(async () => {
      const operation = await ctx.client.operations.get({ id: started.id });

      invariant(operation.endedAt !== null, 'the restore is still open');
    });

    return 'ended';
  };

  const live = waitForLive();

  ignoreRejection(live, 'impd may die before it ends');

  const waitForDeath = async (): Promise<string> => {
    await first.died;

    return 'died';
  };

  const how = await Promise.race([live, waitForDeath()]);

  holds.drop();

  if (how === 'died') {
    if (input.stopAgainAt === undefined) {
      await ctx.restartImpd();
    } else {
      const secondHolds = holdVMCalls(ctx, second);

      second.arm();

      const restartToEnd = async (): Promise<void> => {
        await ctx.restartImpd();

        await waitForEnd();
      };

      const again = restartToEnd();

      ignoreRejection(again, 'impd may die before the restore ends');

      await Promise.race([again, second.died]);

      secondHolds.drop();

      // an impd that died as it started never closed its sockets, so the next one takes other ports
      const ports = claimFreePorts(3, { cleanup: 'manual' });

      stack.defer(ports.release);

      await ctx.restartImpd(undefined, {
        env: {
          IMP_API_PORT: String(ports.take()),
          IMP_BROKER_PORT: String(ports.take()),
          IMP_EGRESS_DNS_PORT: String(ports.take()),
        },
      });
    }
  }

  const ended = await waitForEnd().catch(() => 'open' as const);

  // a create or a wake never left its lock, so the lock is free once the restore has ended
  await waitFor(() => {
    invariant(!ctx.imps.isImpBusy(seeded.impId), 'the imp is still locked');
  });

  const wrong = await readWrong(ctx, { input, seeded, ended, zfs });
  const record = await readImpByName(ctx.db, 'dev');

  return {
    label: first.labels[input.stopAt - 1] ?? null,
    secondLabel:
      input.stopAgainAt === undefined ? null : (second.labels[input.stopAgainAt - 1] ?? null),
    end: ended === 'open' ? 'open' : (ended?.state ?? 'never queued'),
    state: record?.state ?? 'gone',
    wrong,
  };
}

function createXfsStorage(dataDir: string, points: DeathPoints | undefined): StorageBackend {
  return createXfsBackend({
    dataDir,
    now: Date.now,
    run: runCommand,
    cloneFile: async (source, target) => {
      const run = async (): Promise<void> => {
        const copied = await runCommand(['cp', '--sparse=always', source, target]);

        invariant(copied.exitCode === 0, copied.stderr);
      };

      await (points === undefined ? run() : points.wrapCall('cp', run));
    },
  });
}

// the zfs and mount commands that change the pool or the mounts
const ZFS_CHANGES = /^(?:zfs (?:clone|create|destroy|promote|rename|snapshot)|mount|umount)\b/u;

function createZfsStorage(
  dataDir: string,
  zfs: ReturnType<typeof buildStubZfs>,
  points: DeathPoints | undefined,
): StorageBackend {
  const run: CommandRunner = (argv, options) => {
    const command = argv.join(' ');

    return points !== undefined && ZFS_CHANGES.test(command)
      ? points.wrapCall(argv.slice(0, 2).join(' '), () => zfs.run(argv, options))
      : zfs.run(argv, options);
  };

  return createZfsBackend({
    dataDir,
    root: 'tank/imp',
    run,
    streams: zfs.streams,
    readMounts: zfs.readMounts,
    readModuleVersion: () => '2.4.4',
  });
}

function wrapStages(storage: StorageBackend, points: DeathPoints): StorageBackend {
  return {
    ...storage,
    writeDiskStage: (...args) =>
      points.wrapCall('writeDiskStage', () => storage.writeDiskStage(...args)),
    removeDiskStage: (...args) =>
      points.wrapCall('removeDiskStage', () => storage.removeDiskStage(...args)),
    commitDiskStage: (...args) =>
      points.wrapCall('commitDiskStage', () => storage.commitDiskStage(...args)),
  };
}

const VM_CALLS = ['launch', 'waitForGuest', 'stopVm', 'removeJail'] as const;

// Makes the place before and after each call of the VM layer a point
function holdVMCalls(ctx: TestImpd, points: DeathPoints) {
  const state = { isDropped: false };

  const holdNext = (call: (typeof VM_CALLS)[number], moment: 'before' | 'after'): void => {
    const hold = ctx.fake.holdCall(call, moment);

    const follow = async (): Promise<void> => {
      await hold.reached;

      await points.pass(`${moment} ${call}`);

      hold.release();

      if (!state.isDropped) {
        holdNext(call, moment);
      }
    };

    ignoreRejection(follow(), 'a pass only ever resolves or waits');
  };

  for (const call of VM_CALLS) {
    holdNext(call, 'before');
    holdNext(call, 'after');
  }

  return {
    // Lets the calls of the next impd through. A call that is held stays held, because this puts a
    // new hold in the place of its own and releases only that one.
    drop: (): void => {
      state.isDropped = true;

      for (const call of VM_CALLS) {
        ctx.fake.holdCall(call, 'before').release();
        ctx.fake.holdCall(call, 'after').release();
      }
    },
  };
}

const MIB = 1024 ** 2;

interface TrialEnd {
  readonly input: Readonly<RestoreTrialInput>;
  readonly seeded: RestorableImp;
  readonly ended: Operation | null | 'open';
  readonly zfs: ReturnType<typeof buildStubZfs>;
}

async function readWrong(ctx: TestImpd, trial: Readonly<TrialEnd>): Promise<string[]> {
  const seeded = trial.seeded;
  const input = trial.input;

  const imp = await readImpByName(ctx.db, 'dev');

  if (imp === undefined) {
    return ['the imp is gone'];
  }

  if (trial.ended === 'open') {
    return ['the restore is still open'];
  }

  const isRestored = trial.ended?.state === 'succeeded';

  const mark = await readMark(seeded.disk);

  const fileBytes = existsSync(seeded.disk) ? statSync(seeded.disk).size : null;

  const held = await readDiskHeldArtifactIds(ctx.db, seeded.impId);

  const wantedState =
    isRestored && input.stateBefore === 'sleeping' ? 'running' : input.stateBefore;

  const stages = [
    ...readdirSync(dirname(seeded.disk)).filter((name) => name.startsWith('restore-')),
    ...trial.zfs.listDatasets().filter((name) => name.startsWith('tank/imp/staging/')),
  ];

  const isFailedBoot =
    input.isBootFailing && imp.state === 'error' && input.stateBefore !== 'stopped';

  const wantedHolds = isRestored && input.storage === 'zfs' ? [seeded.checkpointId] : [];

  return [
    ...(await readBrokenInvariants(ctx, true)),
    ...(imp.diskBytes === fileBytes
      ? []
      : [`the row says ${String(imp.diskBytes)} bytes and the disk has ${String(fileBytes)}`]),
    ...(imp.diskBytes === (isRestored ? MIB : 2 * MIB) ? [] : ['the disk has the wrong size']),
    ...(mark === (isRestored ? 'A' : 'B') ? [] : [`the disk is marked ${mark}`]),
    ...(imp.state === wantedState || isFailedBoot ? [] : [`the imp is ${imp.state}`]),
    ...(isRestored && trial.ended?.cancelRequested === true
      ? ['it took a cancel and went on']
      : []),
    ...(input.event === 'die' && input.fault === undefined && trial.ended !== null && !isRestored
      ? [`it ended ${trial.ended.state} with no cancel`]
      : []),
    ...stages.map((stage) => `the stage ${stage} is left`),
    ...(Bun.deepEquals(held, wantedHolds) ? [] : [`the disk holds ${held.join(', ')}`]),
  ];
}

async function readMark(disk: string): Promise<string> {
  const text = await Bun.file(disk).slice(0, 1).text();

  return text;
}
