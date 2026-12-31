import { getErrorMessage } from '@impz/shared';
import { toTagged } from '@zgeoff/std';
import { writeUnknownBoot } from '../../../platform/db/list-cold-boots';
import { updateImpActivity } from '../../../platform/db/list-imps';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { AdoptedVm } from '../../../vm/runtime/vm-runtime';
import type { SleepMemoryRecord } from '../../../vm/sleep/types';
import type { FilesID } from '../../tables/types';
import type { HeldRecord } from '../../turns/types';
import { getPoolChargeMib } from '../start/get-pool-charge-mib';
import { readElasticPoolMib } from '../start/read-elastic-pool-mib';
import { discardSleep } from './discard-sleep';
import { holdFoundVM } from './hold-found-vm';
import { stampDisk } from './stamp-disk';
import { stopOrphan } from './stop-orphan';
import type { MatchDependencies } from './types';

const SURVIVOR_ERROR = 'could not stop a VM a wake left';

// Lets the guest that a cut wake left go on, and puts its VM on the row of the sleeping imp. A VM
// that it can't adopt is stopped, and the imp stays asleep or boots cold next.
export async function adoptWokenVM(
  deps: MatchDependencies,
  imp: HeldRecord,
  vm: AdoptedVm,
): Promise<HeldRecord> {
  const logger = getImpdLogger('imps').with({ imp: imp.name });

  const memory = await deps.sleepMemory.readLoaded(imp.id);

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
    const tagged = await deps.sleepMemory.read(imp.id);

    const isUsed =
      memory === null
        ? false
        : await deps.disk.isMemoryUsed(toTagged<FilesID>(memory.artifact.storageKey));

    // A paused guest never ran from the memory it holds, unless that memory is marked as used. Asked
    // before that memory is spent, a refusal leaves the imp asleep with it.
    const isAdmittedFirst = memory !== null && vm.phase === 'paused' && !isUsed;

    if (isAdmittedFirst) {
      try {
        await admitWokenVM(deps, imp, vm, memory);
      } catch (error) {
        return await leaveAsleep(deps, imp, vm, {
          artifactID: memory.artifact.id,
          reason: getErrorMessage(error),
        });
      }
    }

    // A restored database can name memory older than the one this guest loaded, so memory that is
    // used already is no base for the guest's next sleep, which then writes all of its memory. It goes
    // with the write that names the VM: a restart before that finds both, and adopts the guest again.
    const writeDrop = isUsed ? await deps.sleepMemory.prepareDrop(imp.id) : undefined;

    if (!isUsed && memory !== null) {
      if (tagged !== null) {
        await deps.sleepMemory.hold(imp.id, tagged);

        await deps.updateState(imp, { kind: 'memory-spent' }, (trx) =>
          deps.sleepMemory.spend(imp.id, tagged.artifact.id, trx),
        );
      }

      await deps.disk.markMemoryUsed(toTagged<FilesID>(memory.artifact.storageKey));
    }

    // A VM that a cut wake left paused runs again once admission has its RAM: its seal lands
    // before the guest runs.
    const woken = await vm.wake(async () => {
      if (!isAdmittedFirst) {
        await admitWokenVM(deps, imp, vm, memory);
      }
    });

    if (meta?.agentVersion !== undefined && woken.agentVersion !== meta.agentVersion) {
      throw new Error(`the agent answered as ${woken.agentVersion}, not ${meta.agentVersion}`);
    }

    logger.info('adopted firecracker VM {vmId}, which a wake left', { vmId: vm.handle.vmId });

    await updateImpActivity(deps.db, imp.id, new Date(deps.now()));

    if (woken.bootId !== undefined) {
      await writeUnknownBoot(deps.db, imp.id, woken.bootId, new Date(deps.now()));
    }

    return await deps.updateState(
      imp,
      {
        kind: 'running',
        how: 'adopted',
        vmID: vm.handle.vmId,
        firecrackerVersion: woken.firecrackerVersion,
      },
      writeDrop,
    );
  } catch (error) {
    logger.warning('cannot adopt the VM a wake left: {error}; it boots cold next', {
      error: getErrorMessage(error),
    });

    await stampDisk(deps, imp);

    // a VM that won't stop may still hold the disk, so the snapshot stays until it is gone
    if (!(await stopOrphan(deps, imp.name, vm))) {
      return holdFoundVM(deps, imp, vm, SURVIVOR_ERROR);
    }

    return discardSleep(deps, imp, vm.handle.vmId);
  }
}

// A guest that already runs keeps its RAM and its pages whatever admission says, so a refusal
// would only end its processes.
async function admitWokenVM(
  deps: MatchDependencies,
  imp: HeldRecord,
  vm: AdoptedVm,
  memory: SleepMemoryRecord | null,
): Promise<void> {
  const meta = memory?.meta;

  const elasticPoolMib = await readElasticPoolMib(deps, imp, meta?.hugePages, vm.handle);

  try {
    await deps.admission.admit({
      vmId: vm.handle.vmId,
      id: imp.id,
      name: imp.name,
      reserveMib: Math.max(meta?.ramMib ?? 0, deps.config.wakeReserveMib),
      maySleepImps: false,
      memoryMib: imp.maxMemoryMib,
      hugePagesMib: getPoolChargeMib(imp, meta?.hugePages),
      ...(elasticPoolMib !== undefined && { elasticPoolMib }),
      handle: vm.handle,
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
}

interface RefusedAdoption {
  readonly artifactID: string;
  readonly reason: string;
}

async function leaveAsleep(
  deps: MatchDependencies,
  imp: HeldRecord,
  vm: AdoptedVm,
  refused: RefusedAdoption,
): Promise<HeldRecord> {
  getImpdLogger('imps')
    .with({ imp: imp.name })
    .warning('cannot adopt the VM a wake left: {reason}; it stays asleep', {
      reason: refused.reason,
    });

  // an adoption that a restart cut before the guest ran may have taken the tag off
  const writeRestore = await deps.sleepMemory.prepareRestore(imp.id, refused.artifactID);

  await deps.updateState(imp, { kind: 'sleeping', how: 'memory-back' }, writeRestore);

  if (!(await stopOrphan(deps, imp.name, vm))) {
    return holdFoundVM(deps, imp, vm, SURVIVOR_ERROR);
  }

  await deps.sleepMemory.release(imp.id);

  return imp;
}
