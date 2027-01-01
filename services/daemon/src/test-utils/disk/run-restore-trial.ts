import { expect, onTestFinished } from 'bun:test';
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { readOperationsOfKind } from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { buildStubVmm } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { createImpdOperations } from '../../core/events/create-impd-operations';
import { buildSleepTag } from '../../core/files/build-sleep-tag';
import {
  RESTORE_KIND,
  createRestoreOperation,
} from '../../core/life/restore/create-restore-operation';
import { readDiskHeldArtifactIds } from '../../core/life/restore/read-disk-held-artifact-ids';
import { BootParamsSchema, RESTORE_BOOT_KIND } from '../../core/life/start/boot-params';
import { readImpById } from '../../platform/db/list-imps';
import { usedMemoryFile } from '../../vm/sleep/used-memory-file';
import { buildImpVmPaths } from '../../vm/storage/vm-paths';
import { createZfsCommands } from '../../vm/storage/zfs/zfs-commands';
import { readSleepMeta } from '../vm/read-sleep-meta';
import { buildRestoreTrace } from './build-restore-trace';
import { createDiskResource } from './create-disk-fixture';
import { createFixtureStorage } from './create-fixture-storage';
import { RestoreSeed } from './types';
import type { DiskFixture, Resource, RestoreTrial } from './types';

export async function runRestoreTrial(kind: DiskFixture, trial: RestoreTrial) {
  const cut = trial.cut;
  const variant = trial.variant;
  const second = trial.second;

  const fixture = await createDiskResource(kind);

  const resource = fixture.resource;
  const path = join(resource.directory, 'daemon.sqlite');
  const fails = trial.failBoot === true;

  await interrupt(resource, cut, trial, false);

  const contents = readFileSync(join(resource.directory, 'seed'), 'utf8');
  const seed = RestoreSeed.parse(JSON.parse(contents));
  const cancelled = isCancelled(trial);

  const mark = await checkInterruptedRestore(path, trial);

  if (second !== undefined) {
    await interrupt(resource, second, trial, true);
  }

  const storage = createFixtureStorage(resource);

  // The stand-in stops impd with a zero deadline. Wait for the backend's reclaim pass
  // before the fixture unmounts its datasets and destroys the tree of clones.
  fixture.stack.defer(storage.stop);

  if ((second ?? cut) === 'memory removed before dropStage') {
    const journal = await openSharedDatabase(path);

    try {
      const [work] = await readOperationsOfKind(journal, RESTORE_KIND);

      invariant(work);

      expect(work.steps.find((step) => step.name === 'clear')?.state).toBe('running');

      const memory = storage.resolveImpPaths(seed.imp).snapshotDir;

      expect(existsSync(memory)).toBeFalse();

      if (resource.root === null) {
        const previous = join(resource.dataDir, 'staging', `old-${work.id}`, 'disk.ext4');

        expect(readFileSync(previous, 'utf8')).toBe('winter');
      } else {
        const guid = await createZfsCommands(fixture.command).readGUID(
          `${resource.root}/staging/old-${work.id}`,
        );

        expect(guid).not.toBeNull();
      }
    } finally {
      await journal.destroy();
    }
  }

  if (second !== undefined && trial.terminal === true) {
    const journal = await openSharedDatabase(path);

    try {
      const [work] = await readOperationsOfKind(journal, RESTORE_KIND);

      const ending = cancelled ? 'cancelled' : 'succeeded';

      expect(work?.state).toBe(ending);
    } finally {
      await journal.destroy();
    }
  }

  const vmm = buildStubVmm();

  if (fails) {
    vmm.queue('boot', 'fail');
  }

  if (variant === 'reset') {
    vmm.setIdentityReset(undefined);
  }

  if (trial.survive === true) {
    invariant(seed.vmId !== null);

    vmm.spawnOrphan({
      paths: buildImpVmPaths(storage.resolveImpPaths(seed.imp)),
      vmId: seed.vmId,
      ...(seed.attachment !== undefined && { attachment: seed.attachment }),
    });
  }

  const launches: string[] = [];
  const start = vmm.startGeneration;

  vmm.startGeneration = () => {
    const runner = start();

    return {
      ...runner,
      launch: (plan) => {
        launches.push(plan.vmId);

        return runner.launch(plan);
      },
    };
  };

  let attemptsToSwap = 0;

  const harness = await startTestImpd(fixture.stack, {
    ...(variant === 'refused' && {
      env: { IMP_RAM_BUDGET_MIB: '128', IMP_BOOT_RESERVE_PERCENT: '100' },
    }),
    vmm,
    dataDir: resource.dataDir,
    openDatabase: (now) => openSharedDatabase(path, now),
    createStorage: () => ({
      ...storage,
      swapDisk: (...args) => {
        if (variant === 'parked' && attemptsToSwap++ < 3) {
          return Promise.resolve({ kind: 'unsettled', why: 'waiting for disk' } as const);
        }

        return storage.swapDisk(...args);
      },
      dropStage: async (work) => {
        await storage.dropStage(work);

        if (variant === 'cleanup') {
          throw new Error('lost cleanup reply');
        }
      },
    }),
  });

  const waitForTurn = () =>
    harness.imps.withImp({ kind: 'name', name: 'pond' }, () => Promise.resolve());

  if (variant === 'parked') {
    await waitFor(() => {
      expect(attemptsToSwap).toBe(3);
    });

    await expect(waitForTurn()).rejects.toMatchObject({ code: 'PARKED' });

    const current = await readImpById(harness.db, seed.imp);

    expect(current?.state).toBe('stopped');
    expect(launches).toBeEmpty();

    harness.advance(60_000);

    await waitFor(async () => {
      const [work] = await readOperationsOfKind(harness.db, RESTORE_KIND);

      expect(work?.state).toBe('succeeded');
    });

    expect(attemptsToSwap).toBe(4);
  }

  await waitForTurn();

  const row = await readImpById(harness.db, seed.imp);
  const restores = await readOperationsOfKind(harness.db, RESTORE_KIND);
  const boots = await readOperationsOfKind(harness.db, RESTORE_BOOT_KIND);
  const bytes = await Bun.file(storage.resolveImpPaths(seed.imp).disk).text();
  const holds = await readDiskHeldArtifactIds(harness.db, seed.imp);
  const logged = await harness.db.log.readAfter(0, 500);

  invariant(logged.kind === 'events');

  const triggers = logged.events.flatMap((event) =>
    event.ev === 'ImpChanged' && event.reason === 'restored' ? [event.detail] : [],
  );

  const failed = variant === 'lost' || variant === 'running-loss' || variant === 'stage-failure';
  const swapped = !cancelled && !beforeAdmission(cut) && !failed;

  if (swapped && typeof mark === 'string' && mark !== 'running') {
    const live =
      resource.root === null
        ? statSync(storage.resolveImpPaths(seed.imp).disk, { bigint: true }).ino.toString()
        : await createZfsCommands(fixture.command).readGUID(`${resource.root}/disks/${seed.imp}`);

    expect(live).toBe(mark);
  }

  invariant(row);

  const attempts = join(resource.directory, 'launches');
  const earlier = existsSync(attempts) ? readFileSync(attempts, 'utf8').trim().split('\n') : [];

  if (variant === 'cleanup') {
    expect(harness.logs.some((line) => line.includes('lost cleanup reply'))).toBeTrue();
  }

  if (variant === 'refused' || row.state === 'error') {
    expect(row.error).toBeTruthy();
  }

  if (cancelled && row.state === 'error') {
    expect(row.error).toContain('cancelled');
    expect(row.error).toContain('Could not restart the old disk');

    if (fails && second === undefined) {
      expect(row.error).toContain('boot failed');
    }
  }

  if (trial.survive === true) {
    expect(row.vmId).toBe(seed.vmId);
  }

  if (row.vmId === null) {
    expect(vmm.alive.size).toBe(0);
  } else {
    const pid = vmm.findStartedPid(row.vmId);

    invariant(pid !== null);

    expect([...vmm.alive]).toStrictEqual([pid]);
    expect(vmm.readState(pid)).toBe('Running');
  }

  expect(row.state).toBe(trial.state);
  expect(row.vmId !== null).toBe(trial.state === 'running');
  expect(row.isIdentityResetPending).toBe(variant === 'reset' || variant === 'fail');

  const diskBytes = swapped ? 10 : 6;

  expect(row.diskBytes).toBe(diskBytes);

  const memory = await readSleepMeta(harness.db, seed.imp);

  if (variant === 'lost' || variant === 'cancel-sleep') {
    expect(memory).not.toBeNull();

    const tagged = await harness.artifacts.readTagged(buildSleepTag(seed.imp));

    invariant(tagged);

    const file = await storage.openPart(tagged.storageKey, 'mem');

    expect(usedMemoryFile.probe(file)).toBeFalse();
  } else {
    expect(memory).toBeNull();
  }

  if (!beforeAdmission(cut)) {
    const [restore] = restores;

    invariant(restore);

    expect(restores).toHaveLength(1);

    const completed = failed ? 'failed' : 'succeeded';
    const state = cancelled ? 'cancelled' : completed;

    expect(restore.state).toBe(state);

    const stage = join(resource.dataDir, 'staging');

    expect(existsSync(join(stage, `op-${restore.id}`))).toBeFalse();
    expect(existsSync(join(stage, `old-${restore.id}`))).toBeFalse();

    if (resource.root !== null) {
      const zfs = createZfsCommands(fixture.command);

      const replacement = await zfs.readGUID(`${resource.root}/staging/op-${restore.id}`);
      const retired = await zfs.readGUID(`${resource.root}/staging/old-${restore.id}`);

      expect([replacement, retired]).toStrictEqual([null, null]);
    }

    if (trial.child === 'none') {
      expect(boots).toHaveLength(0);
      expect([...earlier, ...launches]).toBeEmpty();
    } else {
      expect(boots).toHaveLength(1);

      const [child] = boots;

      invariant(child);

      expect(child.parentId).toBe(restore.id);
      expect(child.state).toBe(trial.child ?? 'succeeded');

      const vmID = BootParamsSchema.parse(child.params).vmId;

      if (row.state === 'running') {
        expect(row.vmId).toBe(vmID);
      }

      const ids = [...earlier, ...launches];

      expect(ids).toStrictEqual(Array.from({ length: trial.attempts ?? 1 }, () => vmID));

      expect(BootParamsSchema.parse(child.params).isIdentityReset).toBe(
        variant === 'reset' || variant === 'fail' || variant === 'confirmed',
      );
    }
  }

  if (swapped) {
    expect(existsSync(storage.resolveImpPaths(seed.imp).snapshotDir)).toBeFalse();
  }

  const expectedBytes = swapped ? 'springtime' : 'winter';

  expect(bytes).toBe(expectedBytes);

  invariant(row.imageArtifactId !== null);

  // on ZFS the disk is a clone, of the image until the restore swaps it
  const origin = swapped ? seed.checkpoint : row.imageArtifactId;
  const expectedHolds = resource.root === null ? [] : [origin];

  expect(holds).toStrictEqual(expectedHolds);
  expect(triggers).toHaveLength(Number(swapped));

  if (swapped) {
    expect(triggers[0]).toMatchObject({ trigger: seed.checkpoint });
  }
}

async function interrupt(resource: Resource, cut: string, trial: RestoreTrial, recover: boolean) {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, 'run-restore-cut.ts'),
      JSON.stringify(resource),
      cut,
      trial.variant,
      recover ? 'recover' : 'start',
      trial.failBoot === true ? 'fail' : 'ok',
      trial.cut === 'after stageDisk' && trial.variant === 'normal' ? 'survivor' : 'gone',
    ],
    { env: { ...process.env, TMPDIR: resource.directory }, stderr: 'pipe', stdout: 'ignore' },
  );

  onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  });

  const error = await new Response(child.stderr).text();

  await child.exited;

  invariant(child.signalCode === 'SIGKILL', error);

  const file = join(resource.directory, 'cut');
  const trace = z.array(z.string()).parse(JSON.parse(readFileSync(file, 'utf8')));

  expect(trace.at(-1)).toBe(cut);

  unlinkSync(file);

  const expected = buildRestoreTrace(trial, recover, resource.root === null);
  const index = expected.indexOf(cut);

  invariant(index !== -1, cut);

  const prefix = expected.slice(0, index + 1);

  expect(trace).toStrictEqual(prefix);
}

function isCancelled(trial: RestoreTrial) {
  return trial.variant.startsWith('cancel');
}

async function checkInterruptedRestore(path: string, trial: RestoreTrial) {
  const db = await openSharedDatabase(path);

  const cancelled = isCancelled(trial);

  try {
    const [operation] = await readOperationsOfKind(db, RESTORE_KIND);

    if (beforeAdmission(trial.cut)) {
      expect(operation).toBeUndefined();

      return null;
    }

    invariant(operation);

    const late = operation.steps.find((step) => step.name === 'swap')?.state !== 'queued';

    if (trial.terminal === true && trial.second === undefined) {
      const ending = trial.variant === 'lost' ? 'failed' : 'succeeded';

      expect(operation.state).toBe(ending);
    }

    if (trial.variant === 'stop') {
      expect(late).toBeTrue();
    }

    if (cancelled || late) {
      const runner = createImpdOperations({
        db,
        definitions: [createRestoreOperation().definition],
        now: Date.now,
        ids: buildTimeSortedIds(),
        pause: () => Promise.resolve(),
      });

      const result = await runner.cancel(operation.id);

      const expected = cancelled ? undefined : 'TOO_LATE';

      expect(result).toBe(expected);
    }

    return operation.result;
  } finally {
    await db.destroy();
  }
}

function beforeAdmission(cut: string) {
  return cut === 'before queue' || cut.endsWith(' preflight');
}
