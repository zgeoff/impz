import { chmodSync, lchownSync, mkdirSync, rmSync } from 'node:fs';
import { readOperation } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import type { HeldRecord } from '../../core/turns/types';
import { buildPlacement } from '../../imps/imps/build-placement';
import { findImpHandle } from '../../imps/imps/find-imp-handle';
import type { ImpClock, ImpDisk, ImpHost, ImpVms } from '../../imps/imps/imp-context';
import type { ImpVmOps } from '../../imps/imps/imp-vm-ops';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { IMPD_USER } from '../../platform/process/impd-user';
import { BootChildSchema } from '../../vm/runtime/boot-params';
import { SLEEP_KIND, SleepParamsSchema } from '../../vm/runtime/sleep-params';
import { buildSnapshotIdentity, writeSnapshotMeta } from '../../vm/sleep/snapshot-meta';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import { buildWatchdogSlot } from '../../vm/storage/build-imp-paths';
import { isDiskFullError } from '../../vm/storage/disk-full-error';

export async function writeWatchdogSnapshot(
  context: ImpHost & Pick<ImpClock, 'now'> & ImpVms & ImpDisk,
  ops: Pick<ImpVmOps, 'withSleepSlot'>,
  imp: HeldRecord,
  operationId: string,
): Promise<void> {
  const paths = context.findPaths(imp.id);
  const slot = buildWatchdogSlot(paths.directory);
  const handle = findImpHandle(imp);

  if (handle === null) {
    return;
  }

  const readCapture = async () => {
    const work = await readOperation(context.db, operationId);

    const stop = work?.steps.find((step) => step.name === 'stop');

    invariant(stop && work?.targetId === imp.id);

    if (stop.undoRecord === null) {
      return null;
    }

    const saved = BootChildSchema.parse(stop.undoRecord);

    invariant(saved.record.vmId === imp.vmId);

    const child = await readOperation(context.db, saved.childId);

    if (!child) {
      return { state: 'missing' as const, endedAt: null };
    }

    invariant(
      child.parentId === operationId && child.targetId === imp.id && child.kind === SLEEP_KIND,
    );

    const params = SleepParamsSchema.parse(child.params);

    invariant(
      params.vmId === imp.vmId &&
        params.impId === imp.id &&
        params.target?.snapshotDir === slot.snapshotDir &&
        params.commit === null,
    );

    return child;
  };

  const writeSlot = async () => {
    // A jailed VM opens the files impd makes here, so it must pass through.
    mkdirSync(slot.snapshotDir, { recursive: true, mode: 0o711 });

    await ops.withSleepSlot(() =>
      context.vms.sleepVm(handle, {
        ...buildPlacement(imp),
        target: slot,
        parent: { operationId, step: 'stop' },
      }),
    );
  };

  let capture = await readCapture();

  let failure: Error | undefined;

  if (capture === null) {
    try {
      // A linked capture owns the slot. Only a new one may free the old diagnostic first.
      rmSync(slot.snapshotDir, { recursive: true, force: true });

      await context.diskBudget.withRoom(imp.memoryMib * 1024 * 1024, writeSlot);
    } catch (error) {
      failure = error instanceof Error ? error : new Error(getErrorMessage(error));
    }

    // A lost reply may leave a successful child or one that still owns the files.
    capture = await readCapture();
  }

  if (capture?.state === 'running' || capture?.state === 'queued') {
    throw new Error('The watchdog snapshot has not finished.');
  }

  try {
    if (capture?.state !== 'succeeded') {
      throw failure ?? new Error('The watchdog snapshot did not finish.');
    }

    writeSnapshotMeta(slot, {
      ...buildSnapshotIdentity(readVmIdentity(paths), context.identity),
      createdAt: capture.endedAt ?? context.now(),
      memoryMib: imp.memoryMib,
      ramMib: 0,
    });

    for (const file of [slot.vmstate, slot.memFile, slot.snapshotMeta]) {
      lchownSync(file, IMPD_USER.uid, IMPD_USER.gid);
      chmodSync(file, 0o600);
    }

    chmodSync(slot.snapshotDir, 0o700);

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .info('the watchdog kept its memory in {snapshotDir}', { snapshotDir: slot.snapshotDir });
  } catch (error) {
    rmSync(slot.snapshotDir, { recursive: true, force: true });

    const what = isDiskFullError(error) ? 'no watchdog snapshot' : 'the watchdog snapshot failed';

    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('{what}: {error}', { what, error: getErrorMessage(error) });
  }
}
