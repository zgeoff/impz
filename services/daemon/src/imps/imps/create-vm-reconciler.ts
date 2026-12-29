import { rmSync } from 'node:fs';
import { getErrorMessage } from '@impz/shared';
import { toTagged } from '@zgeoff/std';
import { commitImpFact } from '../../core/state/write-imp-fact';
import type { FilesID } from '../../core/tables/types';
import type { ImpTurns } from '../../core/turns/create-imp-turns';
import { toHeldRecord } from '../../core/turns/to-held-record';
import type { HeldRecord } from '../../core/turns/types';
import { writeUnknownBoot } from '../../platform/db/list-cold-boots';
import { updateImpActivity } from '../../platform/db/list-imps';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { snapshotTypeFile } from '../../vm/runtime/snapshot-type-file';
import type { AdoptedVm } from '../../vm/runtime/vm-runtime';
import { readVmIdentity } from '../../vm/sleep/vm-identity';
import { buildWatchdogSlot } from '../../vm/storage/build-imp-paths';
import type { ImpPaths } from '../../vm/storage/build-imp-paths';
import { dropSleepMemory } from './drop-sleep-memory';
import { getPoolChargeMib } from './get-pool-charge-mib';
import { holdSurvivorPool } from './hold-survivor-pool';
import type { ImpClock, ImpDisk, ImpHost, ImpMemory, ImpVms } from './imp-context';
import type { ImpVmOps } from './imp-vm-ops';
import { readElasticPoolMib } from './read-elastic-pool-mib';

// The VM IDs that operations launched. Held ones belong to an operation that is still open, an undo
// included. Booted ones belong to a boot in any state. Wakes and sleeps belong to one that is still
// open after recovery, so its undo could not stop the VM. Forks name the VM of their source.
interface OperationVms {
  readonly held: ReadonlySet<string>;
  readonly booted: ReadonlySet<string>;
  readonly wakes: ReadonlySet<string>;
  readonly sleeps: ReadonlySet<string>;
  readonly forks: ReadonlySet<string>;
}

export interface VmReconciler {
  readonly isWaitingForRam: (id: string) => boolean;
  readonly retryPausedVms: () => Promise<void>;
  readonly reconcileImp: (
    imp: HeldRecord,
    adopted: AdoptedVm | undefined,
    operationVms: OperationVms,
  ) => Promise<HeldRecord>;

  // stops every group whose VM ID is not in held
  readonly killUnknownVms: (
    held: ReadonlySet<string>,
    adopted: readonly AdoptedVm[],
  ) => Promise<void>;
}

export function createVmReconciler(
  context: ImpHost & Pick<ImpClock, 'now'> & ImpVms & ImpMemory & Pick<ImpDisk, 'sleepMemory'>,
  ops: ImpVmOps,
  turns: Pick<ImpTurns, 'tryWithImp'>,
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

  // A VM that will not stop may hold the disk, so the imp goes to error and its row names the
  // survivor: a later stop finds it, even after a second restart.
  const holdSurvivor = (imp: HeldRecord, vm: AdoptedVm, error: string): Promise<HeldRecord> => {
    holdSurvivorPool(context, imp, vm.handle);

    if (imp.state === 'error' && imp.vmId === vm.handle.vmId) {
      return Promise.resolve(imp);
    }

    return ops.updateState(imp, {
      kind: 'failed',
      survivor: vm.handle.vmId,
      error,
    });
  };

  const waiting = new Map<string, AdoptedVm>();

  const resumeAdmitted = async (imp: HeldRecord, vm: AdoptedVm): Promise<void> => {
    const paths = context.findPaths(imp.id);
    const recorded = readVmIdentity(paths);

    const elasticPoolMib = await readElasticPoolMib(context, imp, recorded?.hugePages, vm.handle);

    try {
      await context.admission.admit({
        vmId: vm.handle.vmId,
        id: imp.id,
        name: imp.name,
        reserveMib: context.config.wakeReserveMib,
        maySleepImps: false,
        memoryMib: imp.maxMemoryMib,
        hugePagesMib: getPoolChargeMib(imp, recorded?.hugePages),
        ...(elasticPoolMib !== undefined && { elasticPoolMib }),
      });
    } catch (error) {
      if (waiting.get(imp.id) === vm) {
        return;
      }

      waiting.set(imp.id, vm);

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('could not admit its paused VM: {error}; it stays paused', {
          error: getErrorMessage(error),
        });

      return;
    }

    if ((await vm.resume()) === 'running') {
      waiting.delete(imp.id);
    }
  };

  const leaveAsleep = async (
    imp: HeldRecord,
    vm: AdoptedVm,
    artifactId: string,
    reason: string,
  ): Promise<HeldRecord> => {
    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('cannot adopt the VM a wake left: {reason}; it stays asleep', { reason });

    // an adoption that a restart cut before the guest ran may have taken the tag off
    await context.sleepMemory.restore(imp.id, artifactId);

    if (!(await stopOrphan(imp.name, vm))) {
      return holdSurvivor(imp, vm, 'could not stop a VM a wake left');
    }

    await context.sleepMemory.release(imp.id);

    return imp;
  };

  const wakeOrphan = async (imp: HeldRecord, vm: AdoptedVm): Promise<HeldRecord> => {
    const handle = vm.handle;

    const memory = await context.sleepMemory.readLoaded(imp.id);

    const meta = memory?.meta;

    try {
      if (vm.phase === 'unresponsive') {
        throw new Error('its API does not answer');
      }

      // The memory of a fork holds the source's identity and names its drive: only the wake that
      // claims the guest and patches the drive may run it.
      if (meta?.fork !== undefined) {
        throw new Error('it holds the memory of a fork, which only its own wake may resume');
      }

      // The guest runs from the memory once it resumes, so the memory loses its `sleep` tag first
      // and stays as the guest's base: a restart that lands after the resume never wakes from
      // memory that a guest has run past.
      const tagged = await context.sleepMemory.read(imp.id);

      // A guest that already runs keeps its RAM and its pages whatever admission says, so a refusal
      // would only end its processes.
      const admit = async (): Promise<void> => {
        const elasticPoolMib = await readElasticPoolMib(context, imp, meta?.hugePages, handle);

        try {
          await context.admission.admit({
            vmId: handle.vmId,
            id: imp.id,
            name: imp.name,
            reserveMib: Math.max(meta?.ramMib ?? 0, context.config.wakeReserveMib),
            maySleepImps: false,
            memoryMib: imp.maxMemoryMib,
            hugePagesMib: getPoolChargeMib(imp, meta?.hugePages),
            ...(elasticPoolMib !== undefined && { elasticPoolMib }),
            handle,
          });
        } catch (error) {
          if (vm.phase !== 'running') {
            throw error;
          }

          getImpdLogger('imps')
            .with({ imp: imp.name })
            .warning('adopting the running VM a wake left without the room for it: {reason}', {
              reason: getErrorMessage(error),
            });
        }
      };

      const isUsed =
        memory === null
          ? false
          : await context.disk.isMemoryUsed(toTagged<FilesID>(memory.artifact.storageKey));

      // A paused guest never ran from the memory it holds, unless that memory is marked as used. Asked
      // before that memory is spent, a refusal leaves the imp asleep with it.
      const isAdmittedFirst = memory !== null && vm.phase === 'paused' && !isUsed;

      if (isAdmittedFirst) {
        try {
          await admit();
        } catch (error) {
          return await leaveAsleep(imp, vm, memory.artifact.id, getErrorMessage(error));
        }
      }

      // A restored database can name memory older than the one this guest loaded, so memory that is
      // used already is no base for the guest's next sleep, which then writes all of its memory.
      if (isUsed) {
        await context.sleepMemory.drop(imp.id);
      } else if (memory !== null) {
        if (tagged !== null) {
          await context.sleepMemory.hold(imp.id, tagged);
          await context.sleepMemory.spend(imp.id, tagged.artifact.id);
        }

        await context.disk.markMemoryUsed(toTagged<FilesID>(memory.artifact.storageKey));
      }

      // A VM that a cut wake left paused runs again once admission has its RAM: its seal lands
      // before the guest runs.
      const admitAtResume = isAdmittedFirst ? () => Promise.resolve() : admit;

      const woken = await vm.wake(admitAtResume);

      if (meta?.agentVersion !== undefined && woken.agentVersion !== meta.agentVersion) {
        throw new Error(`the agent answered as ${woken.agentVersion}, not ${meta.agentVersion}`);
      }

      getImpdLogger('imps')
        .with({ imp: imp.name })
        .info('adopted firecracker VM {vmId}, which a wake left', { vmId: handle.vmId });

      await updateImpActivity(context.db, imp.id, new Date(context.now()));

      if (woken.bootId !== undefined) {
        await writeUnknownBoot(context.db, imp.id, woken.bootId, new Date(context.now()));
      }

      return await ops.updateState(imp, {
        kind: 'adopted',
        vmID: handle.vmId,

        firecrackerVersion: woken.firecrackerVersion,
      });
    } catch (error) {
      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('cannot adopt the VM a wake left: {error}; it boots cold next', {
          error: getErrorMessage(error),
        });

      const isStopped = await stopOrphan(imp.name, vm);

      if (isStopped || !holdSurvivorPool(context, imp, vm.handle)) {
        context.admission.release(imp.id);
      }

      // a VM that won't stop may still hold the disk, so the snapshot stays until it is gone
      if (!isStopped) {
        return holdSurvivor(imp, vm, 'could not stop a VM a wake left');
      }

      await dropSleepMemory(context, imp.id);

      context.faults.sampleKernelFault(imp, vm.handle.vmId);

      return ops.updateState(imp, {
        kind: 'fallback',
        vmID: vm.handle.vmId,
        fault: context.faults.readVMFault(imp, vm.handle.vmId),
      });
    }
  };

  return {
    isWaitingForRam: (id) => waiting.has(id),

    retryPausedVms: async () => {
      for (const [id, vm] of waiting) {
        await turns.tryWithImp(id, async (imp) => {
          const adopted = context.adoptedHandles.get(id);

          if (
            imp?.state !== 'running' ||
            imp.vmId !== vm.handle.vmId ||
            adopted?.vmId !== imp.vmId ||
            adopted.hasLiveStrays === true
          ) {
            waiting.delete(id);

            return;
          }

          const phase = await context.vms.readVmPhase(vm.handle);

          if (phase === 'paused') {
            await resumeAdmitted(imp, vm);
          } else if (phase !== 'unresponsive') {
            waiting.delete(id);
          }
        });
      }
    },

    reconcileImp: async (found, vm, operationVms) => {
      waiting.delete(found.id);

      const paths = context.findPaths(found.id);
      const imp = adoptLegacyVm(found, vm);

      removePartialFiles(paths);

      const owned = imp.state === 'sleeping' || imp.state === 'stopped' ? null : imp.vmId;

      // A sleep that is open after recovery could neither resume nor stop its VM, which may hold the
      // disk: the row keeps the VM ID in error, and a later stop finds it.
      if (
        vm !== undefined &&
        imp.state === 'running' &&
        vm.handle.vmId === owned &&
        operationVms.sleeps.has(vm.handle.vmId)
      ) {
        return holdSurvivor(found, vm, 'could not stop a VM a sleep left');
      }

      // A fork that is open after recovery may have left its source's VM paused, and one that
      // neither resumes nor stops may hold the disk: the row names it, as it does for a sleep. A
      // source that runs again is fine, and what the fork left is its open operation's to undo.
      if (
        vm !== undefined &&
        imp.state === 'running' &&
        vm.handle.vmId === owned &&
        vm.phase !== 'running' &&
        operationVms.forks.has(vm.handle.vmId)
      ) {
        return holdSurvivor(found, vm, 'could not stop a VM a fork left');
      }

      // an operation that is undoing owns this VM, and the sweep after the settle agrees
      if (vm !== undefined && vm.handle.vmId !== owned && operationVms.held.has(vm.handle.vmId)) {
        // A wake that is open after recovery could not stop its VM, which may hold the disk: the
        // row names the survivor, as it does for a wake that failed in this process.
        if (imp.state === 'sleeping' && operationVms.wakes.has(vm.handle.vmId)) {
          return holdSurvivor(imp, vm, 'could not stop a VM a wake left');
        }

        return imp;
      }

      const orphan = vm !== undefined && vm.handle.vmId !== owned ? vm : undefined;

      // Two VMs on one socket: neither is the sleeping imp's guest to trust, so both go, and the
      // snapshot with them.
      if (imp.state === 'sleeping' && orphan !== undefined && orphan.hasStrays) {
        // a VM that won't stop may still hold the disk, so the imp can't boot cold
        if (!(await stopOrphan(imp.name, orphan))) {
          // the row names the surviving group, so a later stop tries it again
          return holdSurvivor(
            imp,
            orphan,
            "impd could not stop the VMs that share this imp's socket",
          );
        }

        await dropSleepMemory(context, imp.id);

        context.faults.sampleKernelFault(imp, orphan.handle.vmId);

        return ops.updateState(imp, {
          kind: 'fallback',
          vmID: orphan.handle.vmId,
          fault: context.faults.readVMFault(imp, orphan.handle.vmId),
        });
      }

      // A boot launched this VM, and it holds no memory of the sleeping imp: a boot that succeeded
      // before its row committed is no guest that a wake left.
      if (
        imp.state === 'sleeping' &&
        orphan !== undefined &&
        operationVms.booted.has(orphan.handle.vmId)
      ) {
        if (!(await stopOrphan(imp.name, orphan))) {
          return holdSurvivor(imp, orphan, 'could not stop a VM that a cold boot left');
        }

        await dropSleepMemory(context, imp.id);

        context.faults.sampleKernelFault(imp, orphan.handle.vmId);

        return ops.updateState(imp, {
          kind: 'fallback',
          vmID: orphan.handle.vmId,
          fault: context.faults.readVMFault(imp, orphan.handle.vmId),
        });
      }

      if (imp.state === 'sleeping' && orphan !== undefined && orphan.phase !== 'launched') {
        return wakeOrphan(imp, orphan);
      }

      if (orphan !== undefined && !(await stopOrphan(imp.name, orphan))) {
        return holdSurvivor(imp, orphan, 'impd could not stop a VM that no record owns');
      }

      // a second VM on the socket answers for the guest too, so its phase says nothing of the
      // guest's: while one lives, the imp goes to error with the group in its row
      if (orphan === undefined && vm?.hasLiveStrays === true && imp.state === 'running') {
        return holdSurvivor(found, vm, "impd could not stop the VMs that share this imp's socket");
      }

      // a cut sleep leaves its VM paused, and only an imp that runs lets a guest run, once
      // admission has its RAM
      if (orphan === undefined && vm?.phase === 'paused' && imp.state === 'running') {
        await resumeAdmitted(imp, vm);
      }

      // A durable wake takes the memory off its tag when its resume starts, and keeps its hold: a
      // sleeping imp that holds memory no tag names had a guest that may have written the disk.
      const isAsleep = imp.state === 'sleeping';
      const isSpent = isAsleep ? await probeSpentMemory(context, imp.id) : false;

      if (isAsleep && isSpent) {
        getImpdLogger('imps')
          .with({ imp: imp.name })
          .info('a wake was cut and its VM is gone; it boots cold next');

        // a recovered wake that was admitted for its RAM and then failed holds that admission
        context.admission.release(imp.id);

        const vmID = orphan?.handle.vmId ?? null;

        context.faults.sampleKernelFault(imp, vmID);

        const fault = context.faults.readVMFault(imp, vmID);

        await dropSleepMemory(context, imp.id);

        return ops.updateState(imp, {
          kind: 'fallback',
          vmID,
          unexpected: orphan === undefined,
          fault,
        });
      }

      // a wake that a restart cut before its resume left its hold on memory that the tag keeps
      if (isAsleep) {
        await context.sleepMemory.release(imp.id);
      }

      if (orphan !== undefined && imp.vmId === null) {
        const stamped = await commitImpFact(context.db, imp, { kind: 'disk-written' });

        if (stamped !== null) {
          return toHeldRecord(imp, stamped);
        }
      }

      return imp;
    },

    killUnknownVms: async (held, adopted) => {
      for (const vm of adopted) {
        if (!held.has(vm.handle.vmId)) {
          await stopOrphan(vm.impId, vm);
        }
      }
    },
  };
}

// A row that an older impd wrote for a running VM has no VM ID. A VM that the row does not name is
// none that the row's imp started. The row takes the ID of its group record in the write that ends
// the startup adoption.
function adoptLegacyVm(imp: HeldRecord, adopted: AdoptedVm | undefined): HeldRecord {
  if (imp.state !== 'running' || imp.vmId !== null || adopted?.isNamedByLegacyRow !== true) {
    return imp;
  }

  return toHeldRecord(imp, { ...imp, vmId: adopted.handle.vmId });
}

function removePartialFiles(paths: ImpPaths): void {
  const slot = buildWatchdogSlot(paths.directory);

  for (const path of [paths.memTouched, paths.vmIdentity, slot.memTouched]) {
    rmSync(`${path}.new`, { force: true });
  }

  for (const directory of [paths.snapshotDir, slot.snapshotDir]) {
    rmSync(snapshotTypeFile.buildPath({ snapshotDir: directory }), { force: true });
  }
}

// whether a guest resumed from the memory that the imp sleeps on
async function probeSpentMemory(
  context: Pick<ImpDisk, 'sleepMemory'> & Pick<ImpVms, 'disk'>,
  impId: string,
): Promise<boolean> {
  const tagged = await context.sleepMemory.read(impId);

  // a database restored from a copy older than the imp's last wake has the tag back
  const used =
    tagged === null
      ? false
      : await context.disk.isMemoryUsed(toTagged<FilesID>(tagged.artifact.storageKey));

  if (used) {
    return true;
  }

  const held = await context.sleepMemory.readBase(impId);

  if (held === null) {
    return false;
  }

  return tagged?.artifact.id !== held.artifact.id;
}
