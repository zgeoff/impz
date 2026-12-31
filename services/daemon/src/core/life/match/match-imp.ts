import { toTagged } from '@zgeoff/std';
import { match } from 'ts-pattern';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import { removePartialFiles } from '../../../vm/runtime/remove-partial-files';
import type { AdoptedVm } from '../../../vm/runtime/vm-runtime';
import { commitImpFact } from '../../state/write-imp-fact';
import type { FilesID } from '../../tables/types';
import { toHeldRecord } from '../../turns/to-held-record';
import type { HeldRecord } from '../../turns/types';
import { adoptWokenVM } from './adopt-woken-vm';
import { discardSleep } from './discard-sleep';
import { holdFoundVM } from './hold-found-vm';
import { pickImpMatch } from './pick-imp-match';
import { stopOrphan } from './stop-orphan';
import type { MatchDependencies, OperationVMs, PausedVMs } from './types';

interface ImpMatchDependencies extends MatchDependencies {
  readonly pausedVMs: Pick<PausedVMs, 'forget' | 'resume'>;
}

// Makes the row of an imp and the VM that the host has for it agree, after a restart. Returns the
// record as it is then.
export function matchImp(
  deps: ImpMatchDependencies,
  found: HeldRecord,
  vm: AdoptedVm | undefined,
  work: OperationVMs,
): Promise<HeldRecord> {
  deps.pausedVMs.forget(found.id);

  const imp = toNamedRecord(found, vm);

  removePartialFiles(deps.findPaths(imp.id));

  if (vm === undefined) {
    return settleMemory(deps, imp, null);
  }

  return match(pickImpMatch(imp, vm, work))
    .with({ kind: 'settle' }, { kind: 'leave' }, () => Promise.resolve(imp))
    .with({ kind: 'hold' }, (hold) => holdFoundVM(deps, found, vm, hold.error))
    .with({ kind: 'resume' }, async () => {
      await deps.pausedVMs.resume(imp, vm);

      return imp;
    })
    .with({ kind: 'adopt' }, () => adoptWokenVM(deps, imp, vm))
    .with({ kind: 'stop' }, async (stop) => {
      const stamped = await stampDisk(deps, imp);
      const isGone = await stopOrphan(deps, imp.name, vm);

      return isGone
        ? settleMemory(deps, stamped, vm.handle.vmId)
        : holdFoundVM(deps, stamped, vm, stop.error);
    })
    .with({ kind: 'discard' }, async (discard) => {
      const isGone = await stopOrphan(deps, imp.name, vm);

      return isGone
        ? discardSleep(deps, imp, vm.handle.vmId)
        : holdFoundVM(deps, imp, vm, discard.error);
    })
    .exhaustive();
}

// A row that an older impd wrote for a running VM has no VM ID. A VM that the row does not name is
// none that the row's imp started. The row takes the ID of its group record in the write that ends
// the match.
function toNamedRecord(imp: HeldRecord, vm: AdoptedVm | undefined): HeldRecord {
  if (imp.state !== 'running' || imp.vmId !== null || vm?.isNamedByLegacyRow !== true) {
    return imp;
  }

  return toHeldRecord(imp, { ...imp, vmId: vm.handle.vmId });
}

// Settles the memory of an imp that has no VM beside it any more. The ID is the VM that impd just
// stopped for it, or null when there was none.
async function settleMemory(
  deps: ImpMatchDependencies,
  imp: HeldRecord,
  stoppedVMID: string | null,
): Promise<HeldRecord> {
  if (imp.state !== 'sleeping') {
    return imp;
  }

  const isSpent = await probeSpentMemory(deps, imp.id);

  if (isSpent) {
    getImpdLogger('imps')
      .with({ imp: imp.name })
      .info('a wake was cut and its VM is gone; it boots cold next');

    return discardSleep(deps, imp, stoppedVMID);
  }

  // a wake that a restart cut before its resume left its hold on memory that the tag keeps
  await deps.sleepMemory.release(imp.id);

  return imp;
}

// Whether a guest resumed from the memory that the imp sleeps on. A stored wake takes the memory
// off its tag when its resume starts, and keeps its hold: a sleeping imp that holds memory no tag
// names had a guest that may have written the disk.
async function probeSpentMemory(
  deps: Pick<MatchDependencies, 'disk' | 'sleepMemory'>,
  impID: string,
): Promise<boolean> {
  const tagged = await deps.sleepMemory.read(impID);

  // a database restored from a copy older than the imp's last wake has the tag back
  const isUsed =
    tagged === null
      ? false
      : await deps.disk.isMemoryUsed(toTagged<FilesID>(tagged.artifact.storageKey));

  if (isUsed) {
    return true;
  }

  const held = await deps.sleepMemory.readBase(impID);

  return held !== null && tagged?.artifact.id !== held.artifact.id;
}

// Stamps the disk of an imp whose row names no VM, because the VM found beside it may have written
// to that disk. This comes before the stop: a restart after the stop finds no VM to stamp for.
async function stampDisk(
  deps: Pick<ImpMatchDependencies, 'db'>,
  imp: HeldRecord,
): Promise<HeldRecord> {
  const stamped = await commitImpFact(deps.db, imp, { kind: 'disk-written' });

  return stamped === null ? imp : toHeldRecord(imp, stamped);
}
