import { rmSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import { writeUnknownBoot } from '../../platform/db/list-cold-boots';
import { updateImpActivity } from '../../platform/db/list-imps';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { AdoptedVm } from '../../vm/runtime/vm-runtime';
import {
  readLoadingMeta,
  readSnapshotMeta,
  removeSnapshot,
  removeSnapshotMeta,
  resetSnapshotLoading,
} from '../../vm/sleep/snapshot-meta';
import { buildWatchdogSlot } from '../../vm/storage/build-imp-paths';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import type { ImpHost, ImpMemory, ImpVms } from './imp-context';
import { toLockedImp } from './imp-lock';
import type { LockedImp } from './imp-lock';
import type { ImpVmOps } from './imp-vm-ops';

export interface VmReconciler {
  readonly reconcileImp: (imp: LockedImp, adopted: AdoptedVm | undefined) => Promise<LockedImp>;

  readonly killUnknownVms: (
    ids: ReadonlySet<string>,
    adopted: readonly AdoptedVm[],
  ) => Promise<void>;
}

export function createVmReconciler(
  context: ImpHost & ImpVms & ImpMemory,
  ops: ImpVmOps,
): VmReconciler {
  const stopOrphan = async (name: string, vm: AdoptedVm): Promise<boolean> => {
    try {
      await context.vms.stopVm(vm.handle, { isGraceful: false });

      getImpdLogger('imps').with({ imp: name }).info('killed a firecracker VM that no record owns');

      return true;
    } catch (error) {
      getImpdLogger('imps')
        .with({ imp: name })
        .warning('could not kill a VM that no record owns: {error}', {
          error: getErrorMessage(error),
        });

      return false;
    }
  };

  const wakeOrphan = async (imp: LockedImp, paths: ImpPaths, vm: AdoptedVm): Promise<LockedImp> => {
    const handle = vm.handle;
    const loading = readLoadingMeta(paths);

    // The guest never ran, so its disk is as the snapshot left it.
    if (vm.phase === 'launched') {
      await stopOrphan(imp.name, vm);

      if (loading !== null) {
        resetSnapshotLoading(paths);
      }

      return imp;
    }

    const meta = loading ?? readSnapshotMeta(paths);

    try {
      if (vm.phase === 'unresponsive') {
        throw new Error('its API does not answer');
      }

      if (vm.phase === 'paused') {
        throw new Error('it stays paused');
      }

      await context.admission.admit({
        id: imp.id,
        name: imp.name,
        reserveMib: Math.max(meta?.ramMib ?? 0, context.config.wakeReserveMib),
        memoryMib: imp.maxMemoryMib,
      });

      const woken = await vm.finishWake();

      if (meta?.agentVersion !== undefined && woken.agentVersion !== meta.agentVersion) {
        throw new Error(`the agent answered as ${woken.agentVersion}, not ${meta.agentVersion}`);
      }

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .info('adopted firecracker VM {vmId}, which a wake left', { vmId: handle.vmId });

      await updateImpActivity(context.db, imp.id, new Date());

      if (woken.bootId !== undefined) {
        await writeUnknownBoot(context.db, imp.id, woken.bootId, new Date());
      }

      const running = await ops.updateState(imp, {
        reason: 'adopted',
        state: 'running',
        pid: vm.pid,
        vmId: handle.vmId,
        error: null,
        sleptAt: null,
        firecrackerVersion: woken.firecrackerVersion,
      });

      removeSnapshotMeta(paths);

      return running;
    } catch (error) {
      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('cannot adopt the VM a wake left: {error}; it boots cold next', {
          error: getErrorMessage(error),
        });

      context.admission.release(imp.id);

      removeSnapshot(paths);

      if (!(await stopOrphan(imp.name, vm))) {
        return ops.updateState(imp, {
          reason: 'failed',
          state: 'error',
          pid: vm.pid,
          vmId: handle.vmId,
          error: 'could not stop a VM a wake left',
        });
      }

      return ops.updateState(imp, {
        reason: 'repaired',
        state: 'stopped',
        pid: null,
        vmId: null,
        nextBootCause: 'wake_fallback',
      });
    }
  };

  return {
    reconcileImp: async (found, vm) => {
      const paths = context.findPaths(found.id);
      const imp = adoptLegacyVm(found, vm);

      removePartialFiles(paths);

      const owned = imp.state === 'sleeping' || imp.state === 'stopped' ? null : imp.pid;
      const orphan = vm !== undefined && vm.pid !== owned ? vm : undefined;

      // Two VMs on one socket: neither is the sleeping imp's guest to trust, so both go, and the
      // snapshot with them.
      if (imp.state === 'sleeping' && orphan !== undefined && orphan.hasStrays) {
        // a VM that won't stop may still hold the disk, so the imp can't boot cold
        if (!(await stopOrphan(imp.name, orphan))) {
          // the row names the surviving group, so a later stop tries it again
          return ops.updateState(imp, {
            reason: 'failed',
            state: 'error',
            pid: orphan.pid,
            vmId: orphan.handle.vmId,
            error: "impd could not stop the VMs that share this imp's socket",
          });
        }

        removeSnapshot(paths);

        return ops.updateState(imp, {
          reason: 'repaired',
          state: 'stopped',
          pid: null,
          vmId: null,
          nextBootCause: 'wake_fallback',
        });
      }

      if (imp.state === 'sleeping' && orphan !== undefined) {
        return wakeOrphan(imp, paths, orphan);
      }

      if (orphan !== undefined) {
        await stopOrphan(imp.name, orphan);
      }

      if (imp.state === 'sleeping' && readLoadingMeta(paths) !== null) {
        getImpdLogger('imps')
          .with({ imp: imp.name })
          .info('a wake was cut and its VM is gone; it boots cold next');

        removeSnapshot(paths);

        return ops.updateState(imp, {
          reason: 'repaired',
          state: 'stopped',
          pid: null,
          vmId: null,
          nextBootCause: 'wake_fallback',
        });
      }

      return imp;
    },

    killUnknownVms: async (ids, adopted) => {
      for (const vm of adopted) {
        if (!ids.has(vm.impId)) {
          await stopOrphan(vm.impId, vm);
        }
      }
    },
  };
}

// A VM that an older impd started has a pid in its row and no ID. Its group record gets a new ID,
// or keeps the one an earlier start of this impd wrote. The row takes that ID in the write that
// ends the startup adoption, so the adoption is one event.
function adoptLegacyVm(imp: LockedImp, adopted: AdoptedVm | undefined): LockedImp {
  if (
    imp.state !== 'running' ||
    imp.pid === null ||
    imp.vmId !== null ||
    adopted?.pid !== imp.pid
  ) {
    return imp;
  }

  return toLockedImp(imp, { ...imp, vmId: adopted.handle.vmId });
}

function removePartialFiles(paths: ImpPaths): void {
  const slot = buildWatchdogSlot(paths.directory);

  for (const path of [
    paths.vmstate,
    paths.memFile,
    paths.memTouched,
    paths.snapshotMeta,
    paths.vmIdentity,
    slot.vmstate,
    slot.memFile,
    slot.memTouched,
    slot.snapshotMeta,
  ]) {
    rmSync(`${path}.new`, { force: true });
  }
}
