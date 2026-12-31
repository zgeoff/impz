import { chmodSync, lchownSync, mkdirSync, rmSync } from 'node:fs';
import { readOperation } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import type { ImpRecord } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import type { DiskRoom } from '../../../platform/process/disk-room';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { IMPD_USER } from '../../../platform/process/impd-user';
import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import { BootChildSchema } from '../../../vm/runtime/boot-params';
import { SLEEP_KIND, SleepParamsSchema } from '../../../vm/runtime/sleep-params';
import type { BootParent } from '../../../vm/runtime/types';
import type { VmPlacement } from '../../../vm/runtime/vm-runtime';
import { buildSnapshotIdentity, writeSnapshotMeta } from '../../../vm/sleep/snapshot-meta';
import { readVmIdentity } from '../../../vm/sleep/vm-identity';
import type { HostIdentity } from '../../../vm/sleep/vm-identity';
import { buildWatchdogSlot } from '../../../vm/storage/build-imp-paths';
import type { ImpPaths, SnapshotPaths } from '../../../vm/storage/build-imp-paths';
import { isDiskFullError } from '../../../vm/storage/disk-full-error';

interface WatchdogSnapshotDeps {
  readonly db: ImpDatabase;
  readonly now: () => number;
  readonly identity: HostIdentity;
  readonly diskBudget: DiskRoom;
  readonly findPaths: (impId: string) => ImpPaths;
  readonly withSleepSlot: <T>(task: () => Promise<T>) => Promise<T>;

  // writes the memory of the VM to the target as a stored child of the parent, and stops the VM
  readonly saveMemory: (
    handle: VmHandle,
    plan: VmPlacement & { readonly target: SnapshotPaths; readonly parent: BootParent },
  ) => Promise<unknown>;
}

export async function writeWatchdogSnapshot(
  deps: WatchdogSnapshotDeps,
  imp: Pick<ImpRecord, 'id' | 'name' | 'vmId' | 'slot' | 'cpu' | 'memoryMib' | 'jailUid'>,
  operationId: string,
): Promise<void> {
  if (imp.vmId === null) {
    return;
  }

  const paths = deps.findPaths(imp.id);
  const slot = buildWatchdogSlot(paths.directory);
  const handle = buildFirecrackerHandle(imp.vmId);

  const readCapture = async () => {
    const work = await readOperation(deps.db, operationId);

    const stop = work?.steps.find((step) => step.name === 'stop');

    invariant(stop && work?.targetId === imp.id);

    if (stop.undoRecord === null) {
      return null;
    }

    const saved = BootChildSchema.parse(stop.undoRecord);

    invariant(saved.record.vmId === imp.vmId);

    const child = await readOperation(deps.db, saved.childId);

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

    await deps.withSleepSlot(() =>
      deps.saveMemory(handle, {
        impId: imp.id,
        slot: imp.slot,
        cpu: imp.cpu,
        memoryMib: imp.memoryMib,
        jailUid: imp.jailUid,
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

      await deps.diskBudget.withRoom(imp.memoryMib * 1024 * 1024, writeSlot);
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
      ...buildSnapshotIdentity(readVmIdentity(paths), deps.identity),
      createdAt: capture.endedAt ?? deps.now(),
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
