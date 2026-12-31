import { getSpareTotalMib, toWholeBlocks } from '../backends/firecracker/resolve-max-memory-mib';
import type { GuestMemory } from '../backends/firecracker/vm-runner';
import type { VmHandle } from '../imps-contract/vm-handle';
import type { MemoryHotplug } from '../runtime/vm-runtime';
import { findSwappedMib } from './swap-activity';

const POLL_MS = 100;
const STALL_MS = 500;

interface ShrinkOptions {
  readonly timeLimitMs: number;
  readonly sleep?: (durationMs: number) => Promise<void>;
  readonly now: () => number;

  // a guest that is swapping keeps its memory: checked before the unplug and on each poll
  readonly isHeld?: (memory: Readonly<GuestMemory>) => boolean;
}

// Memory the guest swapped out counts as used, so a guest does not shrink below what it would need
// to read its swap back.
export function getShrinkTargetMib(memory: Readonly<GuestMemory>): number {
  const usedMib = memory.totalMib - memory.availableMib + (findSwappedMib(memory) ?? 0);
  const baseMib = memory.totalMib - memory.pluggedMib;

  return Math.max(0, toWholeBlocks(getSpareTotalMib(usedMib) - baseMib));
}

// none: no unplug was asked for; reached: the guest got to the target; stopped: an unplug was asked
// for and ended above the target, on a stall, the time limit or a guest that became held
type UnplugOutcome = 'none' | 'reached' | 'stopped';

export interface ShrinkResult {
  readonly unplug: UnplugOutcome;
  readonly before: Readonly<GuestMemory>;
  readonly targetMib: number;
  readonly reachedMib: number;
  readonly pluggedMib: number;
}

export async function shrinkGuest(
  hotplug: MemoryHotplug,
  handle: VmHandle,
  options: Readonly<ShrinkOptions>,
): Promise<ShrinkResult> {
  const sleep = options.sleep ?? Bun.sleep;
  const now = options.now;
  const deadline = now() + options.timeLimitMs;

  const before = await hotplug.readGuestMemory(handle);

  const targetMib = getShrinkTargetMib(before);

  if (options.isHeld?.(before) === true) {
    // an unplug already under way stops where the guest is
    if (before.requestedMib < before.pluggedMib) {
      await hotplug.requestPluggedMib(handle, before.pluggedMib);
    }

    return {
      unplug: 'none',
      before,
      targetMib,
      reachedMib: before.pluggedMib,
      pluggedMib: Math.max(before.pluggedMib, before.requestedMib),
    };
  }

  if (targetMib >= before.pluggedMib) {
    return {
      unplug: 'none',
      before,
      targetMib,
      reachedMib: before.pluggedMib,
      pluggedMib: Math.max(before.pluggedMib, before.requestedMib),
    };
  }

  await hotplug.requestPluggedMib(handle, targetMib);

  const moved = { pluggedMib: before.pluggedMib, at: now() };
  const reached = { mib: before.pluggedMib };

  for (;;) {
    await sleep(POLL_MS);

    const seen = await hotplug.readGuestMemory(handle);

    reached.mib = Math.max(reached.mib, seen.pluggedMib);

    if (seen.pluggedMib <= targetMib) {
      return {
        unplug: 'reached',
        before,
        targetMib,
        reachedMib: reached.mib,
        pluggedMib: seen.pluggedMib,
      };
    }

    if (options.isHeld?.(seen) === true) {
      await hotplug.requestPluggedMib(handle, seen.pluggedMib);

      return {
        unplug: 'stopped',
        before,
        targetMib,
        reachedMib: reached.mib,
        pluggedMib: seen.pluggedMib,
      };
    }

    if (seen.pluggedMib !== moved.pluggedMib) {
      moved.pluggedMib = seen.pluggedMib;
      moved.at = now();
    }

    if (now() - moved.at >= STALL_MS || now() >= deadline) {
      await hotplug.requestPluggedMib(handle, seen.pluggedMib);

      return {
        unplug: 'stopped',
        before,
        targetMib,
        reachedMib: reached.mib,
        pluggedMib: seen.pluggedMib,
      };
    }
  }
}
