import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { UsageTotals } from './build-usage-totals';
import { collectProtectedImps } from './collect-protected-imps';
import type { createGovernorEvents } from './create-governor-events';
import { pickRoomVictims } from './pick-room-victims';
import type { MemoryDeps } from './ram-governor';
import type { AwakeImp, MakeRoomOptions, RoomOutcome } from './types';

interface RoomDeps extends Pick<
  MemoryDeps,
  'now' | 'monotonicNow' | 'isBusy' | 'trySleep' | 'tryUnplug'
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

const MAKE_ROOM_LIMIT_MS = 60_000;

export function createMakeRoom(deps: RoomDeps): (options: MakeRoomOptions) => Promise<RoomOutcome> {
  return async (options) => {
    const excludeId = options.excludeId;
    const reason = options.reason;
    const protectedId = options.protectedId ?? null;
    const pinned = protectedId === null ? [] : [protectedId];

    const passed = new Set<string>(pinned);

    const deadlineMs = deps.monotonicNow() + MAKE_ROOM_LIMIT_MS;
    const hasTime = () => options.whenShort === 'checkOnly' || deps.monotonicNow() < deadlineMs;
    const reclaim = { isDone: false };
    let slept = 0;
    let diskFull = false;

    for (;;) {
      options.signal?.throwIfAborted();

      const usage = await deps.readEffectiveUsage(excludeId);

      options.signal?.throwIfAborted();
      const shortfall = options.findShortfall(usage);
      const missingMib = shortfall.missingMib;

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

      const picked = pickRoomVictims(usage.awake, usage, shortfall, {
        nowMs: deps.now(),
        sparesPriority: options.sparesPriority,
        isPriorityImp: deps.isPriorityImp,
        isBusy: (id) => deps.isBusy(id) || passed.has(id),
      });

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
          protected: collectProtectedImps(picked.candidates, protectedId),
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
