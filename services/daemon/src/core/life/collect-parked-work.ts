import type { OperationRunner } from '@impz/durable';
import { match } from 'ts-pattern';
import type { ImpTransaction } from '../../platform/db/with-imp-transaction';
import { isBackupCapture } from '../capture/read-open-captures';
import { GROW_KIND, GROW_RECOVERY } from './grow/create-grow-operation';
import { TEMPLATE_RESTORE_KIND } from './load/wake-params';
import { REMOVE_KIND, REMOVE_RECOVERY } from './remove/read-open-removals';
import { RESTART_KIND, RESTART_RECOVERY } from './restart/create-restart-operation';
import { RESTORE_KIND } from './restore/create-restore-operation';
import { pickRestoreReason } from './restore/pick-restore-reason';
import { RESTORE_BOOT_KIND } from './start/boot-params';

type ParkedOperation = ReturnType<OperationRunner<ImpTransaction>['listParked']>[number];

export type ParkedWork = ParkedOperation & { readonly impIds: readonly string[] };

// The parked work with the imps that it holds and what a caller can do about it, a parent before
// the work it waits for. `fileKinds` names the kinds whose target is no imp.
export function collectParkedWork(
  parked: readonly ParkedOperation[],
  fileKinds: readonly string[],
): readonly ParkedWork[] {
  const ordered = parked.toSorted(
    (left, right) => Number(isParent(right.kind)) - Number(isParent(left.kind)),
  );

  return ordered.map((entry) => toParkedWork(entry, fileKinds));
}

function isParent(kind: string): boolean {
  return kind === RESTART_KIND || kind === RESTORE_KIND;
}

function toParkedWork(entry: ParkedOperation, fileKinds: readonly string[]): ParkedWork {
  const holdsImp =
    entry.targetId !== null && !isBackupCapture(entry) && !fileKinds.includes(entry.kind);

  return { ...entry, why: pickReason(entry), impIds: holdsImp ? [entry.targetId] : [] };
}

function pickReason(entry: ParkedOperation): string {
  return match(entry.kind)
    .with(REMOVE_KIND, () => REMOVE_RECOVERY)
    .with(GROW_KIND, () => GROW_RECOVERY)
    .with(RESTART_KIND, () => RESTART_RECOVERY)
    .with(RESTORE_KIND, RESTORE_BOOT_KIND, TEMPLATE_RESTORE_KIND, () => pickRestoreReason(entry))
    .otherwise(() => entry.why);
}
