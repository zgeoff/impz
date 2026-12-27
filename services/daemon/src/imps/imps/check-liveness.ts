import { getErrorMessage } from '@impz/shared';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { updateImpState } from '../../platform/db/update-imp-state';
import type { ImpStateChange } from '../../platform/db/update-imp-state';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import { probeOpenWake } from '../../vm/runtime/read-open-wakes';
import { findImpHandle } from './find-imp-handle';
import type { ImpDisk, ImpHost, ImpMemory, ImpVms } from './imp-context';
import { KERNEL_OOPS_TRIGGER } from './kernel-oops-watch';
import { OOM_KILL_TRIGGER } from './oom-kill-trigger';

export async function checkLiveness(
  context: ImpHost & ImpVms & ImpMemory & Pick<ImpDisk, 'sleepMemory'>,
  imp: ImpRecord,
  canRepair: boolean,
  invalidateRead?: (id: string) => void,
): Promise<ImpRecord> {
  if (context.listParked().some((entry) => entry.impIds.includes(imp.id))) {
    return imp;
  }

  // A guest that resumed took the memory off its tag and holds it, for the reconciler to settle, and
  // a wake that is open holds the memory it restores.
  const lostSnapshot =
    imp.state === 'sleeping' &&
    (await context.sleepMemory.readLoaded(imp.id)) === null &&
    !(await probeOpenWake(context.db, imp.id));

  const handle = findImpHandle(imp) ?? context.adoptedHandles.get(imp.id) ?? null;

  const lostVm =
    imp.state === 'running' && (handle === null || !(await context.vms.probeVm(handle)));

  if ((!lostSnapshot && !lostVm) || !canRepair) {
    return imp;
  }

  // List and find may repair without a turn. Reject any overlapping running read,
  // including one that saw the VM before this repair started.
  invalidateRead?.(imp.id);

  // A stray can outlive the VM the row names, so the group stops before the row lets go of its
  // handle: a stop that fails leaves the imp in error with the handle where a later stop finds it.
  // The imp comes back as it is, so a listing or a startup goes on with the others.
  if (lostVm && handle !== null) {
    const held = await stopLostGroup(context, imp, handle);

    if (held !== null) {
      invalidateRead?.(imp.id);

      return held;
    }
  }

  const trigger = lostVm ? readLostVmTrigger(context, imp) : null;
  const slept = lostVm ? await readSleptChange(context, imp) : null;

  const oopsBootId =
    trigger === KERNEL_OOPS_TRIGGER ? context.kernelOops.readCurrentBootId() : null;

  const change =
    slept !== null && trigger === KERNEL_OOPS_TRIGGER
      ? { ...slept, detail: { trigger }, error: trigger, hasOopsHold: true, oopsBootId }
      : slept;

  const repaired = await updateImpState(
    context.db,
    imp.id,
    change ?? {
      reason: 'repaired',
      state: 'stopped',
      vmId: null,
      awakeUntil: readLastSeenAlive(context, imp),

      nextBootCause: lostVm ? 'recovery' : 'wake_fallback',
      ...(trigger !== null && {
        detail: { trigger },
        error: trigger,
        hasOopsHold: trigger === KERNEL_OOPS_TRIGGER,
        oopsBootId,
      }),
    },
    { state: imp.state, vmId: imp.vmId },
  );

  invalidateRead?.(imp.id);

  if (repaired === undefined) {
    const current = await readImpById(context.db, imp.id);

    return current ?? imp;
  }

  if (lostVm && imp.vmId !== null) {
    context.tracker.endVm(imp.id, imp.vmId);
  }

  const what = lostSnapshot ? 'the snapshot is gone' : (trigger ?? 'firecracker is gone');

  const hold =
    trigger === KERNEL_OOPS_TRIGGER ? '; it stays off its disk until the host reboots' : '';

  getImpdLogger('imps')
    .with({ imp: imp.name })
    .info('{what}; marked it {state}{hold}', { what, state: repaired.state, hold });

  // the guest that mapped a restored template is gone, and a sleep it never wrote releases nothing
  if (lostVm && repaired.state === 'stopped') {
    await context.sleepMemory.releaseTemplates(imp.id);
  }

  if (repaired.state === 'stopped') {
    await context.cgroups.remove(imp.id);
  }

  return repaired;
}

async function stopLostGroup(
  context: ImpHost & ImpVms & ImpMemory,
  imp: ImpRecord,
  handle: VmHandle,
): Promise<ImpRecord | null> {
  try {
    await context.vms.stopVm(handle, { isGraceful: false });

    return null;
  } catch (error) {
    getImpdLogger('imps')
      .with({ imp: imp.name })
      .warning('could not stop its lost VM: {error}', { error: getErrorMessage(error) });

    // a process that survives may still hold the disk
    const held = await updateImpState(
      context.db,
      imp.id,
      {
        reason: 'failed',
        state: 'error',
        vmId: handle.vmId,
        error: `could not stop its VM: ${getErrorMessage(error)}`,
      },
      { state: imp.state, vmId: imp.vmId },
    );

    if (held !== undefined) {
      return held;
    }

    const current = await readImpById(context.db, imp.id);

    return current ?? imp;
  }
}

function readLostVmTrigger(
  context: ImpHost & ImpVms & ImpMemory,
  imp: Readonly<ImpRecord>,
): string | null {
  if (context.host.cgroups?.probeOomKillSinceStart(imp.id) === true) {
    return OOM_KILL_TRIGGER;
  }

  const oopsSeenAt = context.kernelOops.readOopsSeenAt();
  const ranSince = imp.awakeSince?.getTime() ?? 0;

  if (oopsSeenAt === null || ranSince > oopsSeenAt) {
    return null;
  }

  const owners = context.kernelOops.readOopsOwners(context.resources.listThreadOwners);

  return owners === null || owners.has(imp.id) ? KERNEL_OOPS_TRIGGER : null;
}

async function readSleptChange(
  context: Pick<ImpDisk, 'sleepMemory'>,
  imp: ImpRecord,
): Promise<ImpStateChange | null> {
  const meta = await context.sleepMemory.readMeta(imp.id);

  if (meta === null || meta.createdAt <= imp.lastActiveAt.getTime()) {
    return null;
  }

  const sleptAt = new Date(meta.createdAt);

  return {
    reason: 'repaired',
    state: 'sleeping',
    vmId: null,
    sleptAt,
    awakeUntil: sleptAt,
  };
}

function readLastSeenAlive(context: ImpMemory, imp: Readonly<ImpRecord>): Date {
  const sampled = context.resources.readLastSeenAt(imp.id)?.getTime() ?? 0;

  return new Date(Math.max(sampled, imp.lastActiveAt.getTime()));
}
