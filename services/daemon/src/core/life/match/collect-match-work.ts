import type { Operation } from '@impz/durable';
import type { ImpRecord } from '../../../platform/db/list-imps';
import { REMOVE_KIND } from '../../../platform/db/read-open-removals';
import { RESTART_KIND } from '../restart/create-restart-operation';
import { RESTORE_KIND } from '../restore/create-restore-operation';

type OpenWork = Pick<Operation, 'currentStep' | 'ending' | 'kind' | 'targetId'>;

export interface MatchWork<Imp> {
  // the imps that the match settles; the rest belong to work that is open or parked
  readonly imps: readonly Imp[];
  readonly occupied: ReadonlySet<string | null>;
  readonly removing: ReadonlySet<string | null>;
  readonly restarting: ReadonlySet<string | null>;
  readonly restoring: ReadonlySet<string | null>;
}

// Sorts the imps of a host that starts by the open work that owns them.
export function collectMatchWork<Imp extends Pick<ImpRecord, 'id' | 'state'>>(
  imps: readonly Imp[],
  open: readonly OpenWork[],
  parked: ReadonlySet<string>,
): MatchWork<Imp> {
  const removing = collectTargets(open, REMOVE_KIND);
  const restarting = collectTargets(open, RESTART_KIND);

  // a cut swap may have marked the old memory used before its transaction could remove the tag
  const swapping = collectTargets(
    open.filter((work) => work.currentStep === 'swap' && work.ending === null),
    RESTORE_KIND,
  );

  return {
    imps: imps.filter(
      (imp) =>
        !removing.has(imp.id) &&
        !restarting.has(imp.id) &&
        !parked.has(imp.id) &&
        !(imp.state === 'sleeping' && swapping.has(imp.id)),
    ),
    occupied: new Set(open.map((work) => work.targetId)),
    removing,
    restarting,
    restoring: collectTargets(open, RESTORE_KIND),
  };
}

function collectTargets(open: readonly OpenWork[], kind: string): ReadonlySet<string | null> {
  return new Set(open.filter((work) => work.kind === kind).map((work) => work.targetId));
}
