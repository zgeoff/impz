import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { UsageTotals } from './build-usage-totals';
import { collectProtectedImps } from './collect-protected-imps';
import type { createGovernorEvents } from './create-governor-events';
import { pickSleepVictims } from './pick-sleep-victims';
import type { MemoryDeps } from './ram-governor';
import type { AwakeImp, MakeRoomOptions, RoomOutcome } from './types';

interface RoomDeps extends Pick<
  MemoryDeps,
  'now' | 'isBusy' | 'trySleep' | 'tryUnplug' | 'makeRoomLimit'
> {
  readonly readEffectiveUsage: (excludeID: string | null) => Promise<
    UsageTotals & {
      readonly awake: readonly AwakeImp[];
      readonly byVM: ReadonlyMap<string, number>;
    }
  >;
  readonly isPriorityImp: (imp: AwakeImp) => boolean;
  readonly governorEvents: ReturnType<typeof createGovernorEvents>;
}

export function createMakeRoom(deps: RoomDeps): (options: MakeRoomOptions) => Promise<RoomOutcome> {
  return async (options) => {
    const excludeId = options.excludeId;
    const reason = options.reason;
    const protectedId = options.protectedId ?? null;
    const pinned = protectedId === null ? [] : [protectedId];

    const passed = new Set<string>(pinned);

    const limit = options.whenShort === 'checkOnly' ? undefined : deps.makeRoomLimit;
    const deadlineMs = limit === undefined ? null : limit.now() + limit.durationMs;
    const hasTime = () => limit === undefined || deadlineMs === null || limit.now() < deadlineMs;
    const reclaim = { isDone: false };
    let slept = 0;
    let diskFull = false;

    for (;;) {
      options.signal?.throwIfAborted();

      const usage = await deps.readEffectiveUsage(excludeId);

      options.signal?.throwIfAborted();
      const shortfall = options.findShortfall(usage);
      const missingMib = shortfall.missingMib;

      // sleeping a guest on 2 MiB pages frees its pool pages, and next to nothing outside the pool
      const isOrdinary = shortfall.budget === 'ordinary';

      const sleepable = usage.awake
        .filter((imp) => imp.isSleepable !== false && imp.isSurvivor !== true)
        .filter((imp) => !isOrdinary || imp.hugePagesMib === 0)
        .filter((imp) => !options.sparesPriority || !deps.isPriorityImp(imp));

      if (missingMib <= 0 || options.whenShort === 'checkOnly' || !hasTime()) {
        return {
          fits: missingMib <= 0,
          hasTime,
          slept,
          diskFull,
          missingMib,
          effectiveMib: usage.effectiveMib,
          protected: [],
        };
      }

      if (!reclaim.isDone) {
        reclaim.isDone = true;

        // The controller checks for activity after listing elastic guests. A connection
        // that kept a guest busy during the memory reading may already have closed.
        const candidates = usage.awake.filter((imp) => imp.id !== protectedId);

        const freedMib = await deps.tryUnplug(candidates.map((imp) => imp.id));

        if (freedMib > 0) {
          getImpdLogger('governor').info('unplugged {freedMib} MiB from idle imps ({reason})', {
            freedMib: String(freedMib),
            reason,
          });
        }

        continue;
      }

      const time = deps.now();

      const unique = new Map(sleepable.map((imp) => [imp.id, imp]));

      const candidates = [...unique.values()].map((imp) => ({
        id: imp.id,
        name: imp.name,
        attributes: imp.attributes,
        ramMib: usage.byVM.get(imp.handle.vmId) ?? 0,
        lastActiveAt: imp.lastActiveAt,
        held: imp.holdUntil !== null && imp.holdUntil > time,
        busy: deps.isBusy(imp.id) || passed.has(imp.id),
      }));

      const picked = pickSleepVictims(candidates, missingMib);
      const [victim] = picked.victims;

      options.signal?.throwIfAborted();

      if (
        victim === undefined ||
        (!picked.enough && options.whenShort === 'giveUp') ||
        !hasTime()
      ) {
        return {
          fits: false,
          hasTime,
          slept,
          diskFull,
          missingMib,
          effectiveMib: usage.effectiveMib,
          protected: collectProtectedImps(candidates, protectedId),
        };
      }

      const refused = await deps.trySleep(victim.id, reason);

      passed.add(victim.id);

      if (refused === null) {
        slept += 1;

        deps.governorEvents.emitDecision({
          decision: 'slept',
          impId: victim.id,
          name: victim.name,
          trigger: reason,
          usedMib: usage.effectiveMib,
        });
      } else {
        diskFull ||= refused.code === 'DISK_FULL';
      }
    }
  };
}
