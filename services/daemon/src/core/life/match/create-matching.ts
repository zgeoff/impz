import { readOpenOperations } from '@impz/durable';
import { match } from 'ts-pattern';
import { listImps } from '../../../platform/db/list-imps';
import type { ImpRecord } from '../../../platform/db/list-imps';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { removeLegacyVmPids } from '../../../vm/runtime/remove-legacy-vm-pids';
import type { AdoptedVm } from '../../../vm/runtime/vm-runtime';
import { readOpenCreateImps } from '../../create/read-open-create-imps';
import type { HeldRecord } from '../../turns/types';
import { checkReboot } from '../boot/check-reboot';
import { measureImpDisk } from '../grow/measure-imp-disk';
import { resumeSlotLeases } from '../leases/resume-slot-leases';
import { collectMatchWork } from './collect-match-work';
import type { MatchWork } from './collect-match-work';
import { createPausedVMs } from './create-paused-vms';
import type { PausedVMs } from './create-paused-vms';
import { failCutCreate } from './fail-cut-create';
import { matchImp } from './match-imp';
import { readOperationVMs } from './read-operation-vms';
import { stopOrphan } from './stop-orphan';
import { takeOverGuest } from './take-over-guest';
import type { MatchDependencies, MatchTurns, OperationVMs } from './types';

export interface Matching {
  // After a restart, once the open work has run as far as it goes: makes each imp's row agree with
  // its VM, and stops each VM that no row and no open work names.
  readonly matchImps: () => Promise<void>;

  // tries the guests that wait for their RAM once more
  readonly retryPausedVMs: () => Promise<void>;
  readonly isWaitingForRAM: (impID: string) => boolean;
}

export function createMatching(deps: MatchDependencies & MatchTurns): Matching {
  const pausedVMs = createPausedVMs(deps);

  return {
    matchImps: () => runMatch({ ...deps, pausedVMs }),
    retryPausedVMs: pausedVMs.retry,
    isWaitingForRAM: pausedVMs.isWaiting,
  };
}

interface PassDependencies extends MatchDependencies, MatchTurns {
  readonly pausedVMs: PausedVMs;
}

async function runMatch(deps: PassDependencies): Promise<void> {
  const flag = deps.kernelOops.readFlag();

  recordKernelFlag(flag);

  // with namespaces on, the leases came back before any operation went on
  if (deps.config.guestNetns === null) {
    await resumeSlotLeases(deps.guestNetwork);
  }

  const imps = await listImps(deps.db);
  const open = await readOpenOperations(deps.db);

  const parked = new Set(deps.listParked().flatMap((entry) => entry.impIds));

  const work = collectMatchWork(imps, open, parked);

  const operationVMs = await readOperationVMs(deps.db);

  // a create that a restart cut goes on once impd can boot an imp
  const creating = await readOpenCreateImps(deps.db);

  // The jail sweep kills every process of the uid, so the cgroups are empty
  // for their rmdir.
  const adopted = await deps.vms.adoptVms();

  for (const vm of adopted) {
    recordFoundVM(deps, imps, vm, { work, operationVMs });
  }

  for (const impID of deps.cgroups.removeOrphans(new Set(imps.map((imp) => imp.id)))) {
    getImpdLogger('cgroup').info('removed the cgroup of imp {impId}: no imp has that id', {
      impId: impID,
    });
  }

  if (flag === 'set') {
    for (const imp of work.imps) {
      if (imp.state === 'running' || imp.state === 'sleeping' || imp.vmId !== null) {
        deps.faults.rememberStartup(imp);
      }
    }
  }

  // A container restart took the taps of the imps that run, so their traffic counts from the end of
  // the pass, once the taps are back. A namespace's devices came back before the operations went on.
  const counts: (() => Promise<void>)[] = [];

  const guestDeps: Parameters<typeof takeOverGuest>[0] = {
    ...deps,
    startCounting:
      deps.config.guestNetns === null
        ? (imp, handle) => {
            counts.push(() => deps.startCounting(imp, handle));
          }
        : deps.startCounting,
  };

  try {
    await Promise.all(
      work.imps.map((listed) =>
        deps.withMatchTurn(listed.id, async (held) => {
          if (held === undefined) {
            return;
          }

          const found = await readAfterReboot(deps, held);

          const vm = adopted.find((candidate) => candidate.impId === found.id);

          const imp = await matchImp(deps, found, vm, operationVMs);

          if (imp.state === 'running') {
            await takeOverGuest(guestDeps, imp, vm);

            const running = await writeTakeOver(deps, found, imp);

            await checkDisk(deps, running, work);

            return;
          }

          await checkDisk(deps, imp, work);

          if (imp.state === 'creating' && !creating.has(imp.id)) {
            await failCutCreate(deps, imp);
          }
        }),
      ),
    );
  } finally {
    deps.faults.finishStartup();
  }

  await stopUnknownVMs(deps, adopted, { held: operationVMs.held, parked, removing: work.removing });

  // every row an older impd wrote now holds a VM ID or no VM, so a later start needs no pid
  await removeLegacyVmPids(deps.db);

  if (deps.config.guestNetns === null) {
    await deps.guestNetwork.ensureSlots();
    await Promise.all(counts.map((startCounting) => startCounting()));
  }
}

function recordKernelFlag(flag: 'set' | 'clear' | 'unknown'): void {
  match(flag)
    .with('set', () => {
      getImpdLogger('imps').info(
        'the kernel oopsed since the host booted (taint flag D); the host needs a reboot',
      );
    })
    .with('unknown', () => {
      getImpdLogger('imps').warning(
        'cannot read the kernel taint flag; imps a kernel oops held stay held',
      );
    })
    .with('clear', () => {})
    .exhaustive();
}

interface FoundWork {
  readonly work: MatchWork<ImpRecord>;
  readonly operationVMs: OperationVMs;
}

// Takes a VM that the host has under this impd: its charge, its handle and, when open work owns its
// imp, its limits.
function recordFoundVM(
  deps: PassDependencies,
  imps: readonly ImpRecord[],
  vm: AdoptedVm,
  found: FoundWork,
): void {
  if (vm.previousVMID !== undefined) {
    deps.admission.observeAdoption(vm.previousVMID, vm.handle.vmId);
  }

  deps.adoptedHandles.set(vm.impId, { ...vm.handle, hasLiveStrays: vm.hasLiveStrays });

  const owner = imps.find((imp) => imp.id === vm.impId);

  if (owner === undefined) {
    return;
  }

  const isNamed = owner.vmId === vm.handle.vmId;
  const isRestarting = found.work.restarting.has(vm.impId);

  // the VM that a restore launched, which its undo still owns
  const isRestored =
    !isNamed && found.operationVMs.held.has(vm.handle.vmId) && found.work.restoring.has(vm.impId);

  if (found.work.removing.has(vm.impId) || isRestarting || isRestored) {
    vm.adoptCgroup(owner);
  }

  if (isRestarting && isNamed) {
    deps.holdSurvivor(owner, vm.handle.vmId);
  }
}

async function readAfterReboot(deps: PassDependencies, held: HeldRecord): Promise<HeldRecord> {
  if (!held.hasOopsHold) {
    return held;
  }

  const found = await checkReboot(deps.db, held, deps.kernelOops);

  if (!found.hasOopsHold) {
    getImpdLogger('imps')
      .with({ imp: held.name })
      .info('the host rebooted since a kernel oops held its disk');
  }

  return found;
}

// Writes that the imp goes on under this impd. A guest that waits for its RAM isn't up yet, and a
// row from an older impd takes its VM ID here.
function writeTakeOver(
  deps: PassDependencies,
  found: HeldRecord,
  imp: HeldRecord,
): Promise<HeldRecord> {
  if (deps.pausedVMs.isWaiting(imp.id) && found.vmId !== null) {
    return Promise.resolve(imp);
  }

  const stored = found.vmId === null && found.state === 'running' ? found : imp;

  return deps.updateState(stored, { kind: 'adopted', vmID: imp.vmId });
}

async function checkDisk(
  deps: PassDependencies,
  imp: HeldRecord,
  work: MatchWork<ImpRecord>,
): Promise<void> {
  if (work.occupied.has(imp.id) || imp.claim !== undefined || imp.state === 'creating') {
    return;
  }

  await measureImpDisk(deps, imp, {
    holdSurvivor: (survivor) => {
      if (survivor.vmId !== null) {
        deps.holdSurvivor(survivor, survivor.vmId);
      }
    },
    updateState: deps.updateState,
  });
}

interface VMOwners {
  readonly held: ReadonlySet<string>;
  readonly parked: ReadonlySet<string>;
  readonly removing: ReadonlySet<string | null>;
}

// The rows hold the VM IDs that the match wrote, and the open operations hold the VMs they
// launched, undo included. No template build, template restore or adopted wake is live yet.
async function stopUnknownVMs(
  deps: PassDependencies,
  adopted: readonly AdoptedVm[],
  owners: VMOwners,
): Promise<void> {
  const rows = await listImps(deps.db);

  const named = new Set(rows.map((row) => row.vmId));

  for (const vm of adopted) {
    const vmID = vm.handle.vmId;

    const isOwned =
      named.has(vmID) ||
      owners.held.has(vmID) ||
      owners.parked.has(vm.impId) ||
      owners.removing.has(vm.impId);

    if (!isOwned) {
      await stopOrphan(deps, vm.impId, vm);
    }
  }
}
