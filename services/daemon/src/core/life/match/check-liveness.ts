import { readOpenOperations } from '@impz/durable';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import { readImpById } from '../../../platform/db/list-imps';
import type { ImpRecord } from '../../../platform/db/list-imps';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { buildFirecrackerHandle } from '../../../vm/imps-contract/vm-handle';
import type { VmHandle } from '../../../vm/imps-contract/vm-handle';
import { KERNEL_OOPS_TRIGGER, OOM_KILL_TRIGGER } from '../../state/constants';
import { hasKernelFault } from '../../state/decide-imp-change';
import type { FoundImpFact, KernelFault } from '../../state/types';
import { commitImpFact } from '../../state/write-imp-fact';
import { isHeldRecord } from '../../turns/is-held-record';
import type { HeldRecord } from '../../turns/types';
import { RESTART_KIND } from '../restart/create-restart-operation';
import { probeOpenWake } from './read-open-wakes';
import type { LivenessDependencies } from './types';

// Reads whether the VM of an imp still lives, and its memory when it sleeps, and writes what
// happened when one is gone. Every turn on an imp starts with this.
export async function checkLiveness(
  context: LivenessDependencies,
  imp: HeldRecord,
): Promise<ImpRecord> {
  invariant(isHeldRecord(imp), 'Repair needs an active turn.');

  if (context.listParked().some((entry) => entry.impIds.includes(imp.id))) {
    return imp;
  }

  // A guest that resumed took the memory off its tag and holds it until impd's next start settles
  // it, and a wake that is open holds the memory it restores.
  const lostSnapshot =
    imp.state === 'sleeping' &&
    (await context.sleepMemory.readLoaded(imp.id)) === null &&
    !(await probeOpenWake(context.db, imp.id));

  const handle =
    imp.vmId === null
      ? (context.adoptedHandles.get(imp.id) ?? null)
      : buildFirecrackerHandle(imp.vmId);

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

    return failed ?? imp;
  }

  const lostVm =
    imp.state === 'running' && (handle === null || !(await context.vms.probeVm(handle)));

  if (!lostSnapshot && !lostVm) {
    return imp;
  }

  // A restart stops the VM that the row still names, so a missing VM is its own to settle, in the
  // first turn after impd restarts too.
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

  const fact = lostVm
    ? pickLostFact(sleptAt, {
        awakeUntil: readLastSeenAlive(context, imp, handle),
        oom,
        fault: context.faults.readKernelFault(imp),
      })
    : ({ kind: 'stopped', how: 'memory-gone', vmID: null, fault: null } as const);

  // memory whose files are gone still has its tag and its hold
  const writeDrop = lostSnapshot ? await context.sleepMemory.prepareDrop(imp.id) : undefined;

  const repaired = await commitImpFact(context.db, imp, fact, writeDrop);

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
  context: Pick<LivenessDependencies, 'db' | 'vms'>,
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
  context: Pick<LivenessDependencies, 'sleepMemory'>,
  imp: ImpRecord,
): Promise<Date | null> {
  const meta = await context.sleepMemory.readMeta(imp.id);

  if (meta === null || meta.createdAt <= imp.lastActiveAt.getTime()) {
    return null;
  }

  return new Date(meta.createdAt);
}

interface LostVM {
  readonly awakeUntil: Date;
  readonly oom: boolean;
  readonly fault: KernelFault | null;
}

// A VM that died after its sleep saved the memory leaves the imp asleep. Any other leaves it stopped.
function pickLostFact(sleptAt: Date | null, lost: Readonly<LostVM>): FoundImpFact {
  const gone = { how: 'vm-gone', oom: lost.oom, fault: lost.fault } as const;

  return sleptAt === null
    ? { ...gone, kind: 'stopped', awakeUntil: lost.awakeUntil }
    : { ...gone, kind: 'sleeping', sleptAt };
}

function readLastSeenAlive(
  context: Pick<LivenessDependencies, 'sightings'>,
  imp: Readonly<ImpRecord>,
  handle: VmHandle | null,
): Date {
  const seenAt = handle === null ? null : context.sightings.readLastSeenAt(handle.vmId);

  return new Date(Math.max(seenAt?.getTime() ?? 0, imp.lastActiveAt.getTime()));
}
