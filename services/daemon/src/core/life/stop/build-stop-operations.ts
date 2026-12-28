import invariant from 'tiny-invariant';
import { readImpById } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { toHeldRecord } from '../../turns/to-held-record';
import type { HeldRecord } from '../../turns/types';
import type { ForceSleep, StopOwner, StoredStops } from './create-stored-stops';
import { runStop } from './run-stop';
import type { StopPart } from './types';

interface Transitions<Wait> {
  readonly sleepImpVm: (
    imp: HeldRecord,
    reason: string,
    youngGuest?: Wait,
    notice?: ForceSleep,
  ) => Promise<HeldRecord>;
  readonly haltForWatchdog: (imp: HeldRecord, reason: string) => Promise<HeldRecord>;
  readonly bootForWatchdog: (imp: HeldRecord, reason: string) => Promise<HeldRecord>;
}

interface ForcedBy {
  readonly how: 'forced';
  readonly caller: StopOwner['caller'];
}

export interface StopOperations<Wait> {
  readonly startFreshImpVm: (imp: HeldRecord, reason: string) => Promise<HeldRecord>;
  readonly stopImpVm: (
    imp: HeldRecord,
    how: 'asked' | 'forced',
    owner?: StopOwner,
  ) => Promise<HeldRecord>;

  readonly sleepImpVm: (
    imp: HeldRecord,
    how: 'asked' | 'shutdown' | 'ifUnused' | ForcedBy,
    reason: string,
    youngGuest?: Wait,
  ) => Promise<HeldRecord>;
}

export function buildStopOperations<Wait>(
  db: ImpDatabase,
  parts: readonly StopPart[],
  transitions: Transitions<Wait>,
  stored?: StoredStops,
): StopOperations<Wait> {
  const refresh = async (imp: HeldRecord) => {
    const row = await readImpById(db, imp.id);

    invariant(row);

    return toHeldRecord(imp, row);
  };

  return {
    startFreshImpVm: async (imp, reason) => {
      const stopped = await runStop({
        imp,
        parts,
        notice: { to: 'stopped', how: 'restart' },
        transition: () => transitions.haltForWatchdog(imp, reason),
        refresh: () => refresh(imp),
      });

      return transitions.bootForWatchdog(stopped, reason);
    },
    stopImpVm: (imp, how, owner) => {
      invariant(stored);

      return stored.stop(imp, how, owner);
    },
    sleepImpVm: (imp, how, reason, youngGuest) => {
      if (typeof how === 'object') {
        invariant(stored);

        return stored.forceSleep(
          imp,
          (request) => transitions.sleepImpVm(imp, reason, youngGuest, request),
          how.caller,
        );
      }

      return runStop({
        imp,
        parts,
        notice: { to: 'sleeping', how },
        transition: () => transitions.sleepImpVm(imp, reason, youngGuest),
        refresh: () => refresh(imp),
      });
    },
  };
}
