import { readOpenOperations } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { RESTART_KIND } from '../../core/life/restart/create-restart-operation';
import { KERNEL_OOPS_TRIGGER, OOM_KILL_TRIGGER } from '../../core/state/constants';
import { hasKernelFault } from '../../core/state/decide-imp-change';
import type { ObservedImpFact } from '../../core/state/types';
import { commitImpFact } from '../../core/state/write-imp-fact';
import { isHeldRecord } from '../../core/turns/is-held-record';
import type { HeldRecord } from '../../core/turns/types';
import { readImpById } from '../../platform/db/list-imps';
import type { ImpRecord } from '../../platform/db/list-imps';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { VmHandle } from '../../vm/imps-contract/vm-handle';
import { probeOpenWake } from '../../vm/runtime/read-open-wakes';
import { findImpHandle } from './find-imp-handle';
import type { ImpDisk, ImpHost, ImpMemory, ImpVms } from './imp-context';

export async function checkLiveness(
  context: ImpHost & ImpVms & ImpMemory & Pick<ImpDisk, 'sleepMemory'>,
  imp: HeldRecord,
): Promise<ImpRecord> {
  invariant(isHeldRecord(imp), 'Repair needs an active turn.');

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

  if (imp.state === 'error' && handle !== null) {
    context.faults.sampleKernelFault(imp);
  }

  const survivor =
    imp.state === 'error' && handle !== null ? context.faults.readVMFault(imp, imp.vmId) : null;

  if (
    survivor &&
    hasKernelFault(survivor, imp.vmId, true, imp.awakeSince) &&
    handle !== null &&
    !(await context.vms.probeVm(handle))
  ) {
    const kept = await stopLostGroup(context, imp, handle);

    if (kept !== null) {
      return kept;
    }

    const failed = await commitImpFact(context.db, imp, {
      kind: 'failed',
      survivor: null,
      unexpected: true,
      error: KERNEL_OOPS_TRIGGER,
      fault: survivor,
    });

    if (failed !== null) {
      context.admission.release(imp.id);
    }

    return failed ?? imp;
  }

  const lostVm =
    imp.state === 'running' && (handle === null || !(await context.vms.probeVm(handle)));

  if (!lostSnapshot && !lostVm) {
    return imp;
  }

  // The watchdog can lose its VM during capture or between the boot and terminal commits.
  // Its restart owns both observations, including the first turn after impd restarts.
  if (lostVm) {
    const restarts = await readOpenOperations(context.db, { kind: RESTART_KIND });

    if (restarts.some((work) => work.targetId === imp.id)) {
      return imp;
    }
  }

  // A stray can outlive the VM the row names, so the group stops before the row lets go of its
  // handle: a stop that fails leaves the imp in error with the handle where a later stop finds it.
  if (lostVm && handle !== null) {
    const held = await stopLostGroup(context, imp, handle);

    if (held !== null) {
      return held;
    }
  }

  const oom = lostVm && context.host.cgroups?.probeOomKillSinceStart(imp.id) === true;
  const sleptAt = lostVm ? await readSleptAt(context, imp) : null;

  if (lostVm) {
    context.faults.sampleKernelFault();
  }

  const fact: ObservedImpFact = lostVm
    ? {
        kind: 'lost',
        sleptAt,
        awakeUntil: readLastSeenAlive(context, imp),
        oom,
        fault: context.faults.readKernelFault(imp),
      }
    : { kind: 'fallback', vmID: null, fault: null };

  const repaired = await commitImpFact(context.db, imp, fact);

  if (repaired === null) {
    const current = await readImpById(context.db, imp.id);

    return current ?? imp;
  }

  if (lostVm && imp.vmId !== null) {
    context.tracker.endVm(imp.id, imp.vmId);
  }

  const other = oom ? OOM_KILL_TRIGGER : null;
  const trigger = repaired.hasOopsHold ? KERNEL_OOPS_TRIGGER : other;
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
  imp: HeldRecord,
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
    const held = await commitImpFact(context.db, imp, {
      kind: 'failed',
      survivor: handle.vmId,
      error: `could not stop its VM: ${getErrorMessage(error)}`,
    });

    if (held !== null) {
      return held;
    }

    const current = await readImpById(context.db, imp.id);

    return current ?? imp;
  }
}

async function readSleptAt(
  context: Pick<ImpDisk, 'sleepMemory'>,
  imp: ImpRecord,
): Promise<Date | null> {
  const meta = await context.sleepMemory.readMeta(imp.id);

  if (meta === null || meta.createdAt <= imp.lastActiveAt.getTime()) {
    return null;
  }

  return new Date(meta.createdAt);
}

function readLastSeenAlive(context: ImpMemory, imp: Readonly<ImpRecord>): Date {
  const sampled = context.resources.readLastSeenAt(imp.id)?.getTime() ?? 0;

  return new Date(Math.max(sampled, imp.lastActiveAt.getTime()));
}
