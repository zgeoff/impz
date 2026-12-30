import type { ImpAttributes } from '@impz/api';
import type { UsageTotals } from './build-usage-totals';
import type { Shortfall } from './pick-shortfall';
import { pickSleepVictims } from './pick-sleep-victims';
import type { SleepVictims, VictimCandidate } from './pick-sleep-victims';
import type { AwakeImp } from './types';

export interface RoomRules {
  readonly nowMs: number;
  readonly sparesPriority: boolean;
  readonly isPriorityImp: (imp: AwakeImp) => boolean;
  readonly isBusy: (id: string) => boolean;
}

interface RoomCandidate extends VictimCandidate {
  readonly vmID: string;
  readonly name: string;
  readonly attributes: ImpAttributes;
}

interface RoomVictims extends SleepVictims<RoomCandidate> {
  readonly candidates: readonly RoomCandidate[];
}

// The imps to sleep for a shortfall, oldest first, and every imp that was weighed for it.
export function pickRoomVictims(
  awake: readonly AwakeImp[],
  usage: Pick<UsageTotals, 'byVM'>,
  shortfall: Readonly<Pick<Shortfall, 'budget' | 'missingMib'>>,
  rules: RoomRules,
): RoomVictims {
  // sleeping a guest on 2 MiB pages frees its pool pages, and next to nothing outside the pool
  const sleepable = awake
    .filter((imp) => imp.isSleepable !== false && imp.isSurvivor !== true)
    .filter((imp) => shortfall.budget !== 'ordinary' || imp.hugePagesMib === 0)
    .filter((imp) => !rules.sparesPriority || !rules.isPriorityImp(imp));

  const unique = new Map(sleepable.map((imp) => [imp.id, imp]));

  const candidates = [...unique.values()].map((imp) => ({
    id: imp.id,
    vmID: imp.handle.vmId,
    name: imp.name,
    attributes: imp.attributes,
    ramMib: usage.byVM.get(imp.handle.vmId) ?? 0,
    lastActiveAt: imp.lastActiveAt,
    held: imp.holdUntil !== null && imp.holdUntil > rules.nowMs,
    busy: rules.isBusy(imp.id),
  }));

  return { candidates, ...pickSleepVictims(candidates, shortfall.missingMib) };
}
