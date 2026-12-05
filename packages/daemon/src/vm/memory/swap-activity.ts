import type { GuestMemory } from '../backends/firecracker/vm-runner';
import type { SwapSource } from './types';

const PAGE_MIB = 4 / 1024;

export interface SwapInReading {
  readonly mib: number;
  readonly source: SwapSource;
}

export interface SwapActivity {
  readonly observe: (impId: string, memory: Readonly<GuestMemory>, atMs: number) => void;
  readonly isHolding: (impId: string, atMs: number) => boolean;
  readonly forget: (impId: string) => void;
}

// The guest's cumulative reads from swap, in MiB. A guest whose statistics carry no swap-in count
// gets its major faults, a page each, which also count reads of a file's pages.
export function findSwapIn(memory: Readonly<GuestMemory>): SwapInReading | null {
  if (memory.swapInMib !== undefined) {
    return { mib: memory.swapInMib, source: 'swap-in' };
  }

  if (memory.majorFaults !== undefined) {
    return { mib: memory.majorFaults * PAGE_MIB, source: 'major-faults' };
  }

  return null;
}

// Remembers when each guest last read from swap, so every path that gives a guest's memory back
// can leave a guest that is swapping alone for holdMs.
export function createSwapActivity(holdMs: number): SwapActivity {
  const seen = new Map<string, { mib: number; swappedInAtMs: number | null }>();

  return {
    observe: (impId, memory, atMs) => {
      const reading = findSwapIn(memory);

      if (reading === null) {
        return;
      }

      const known = seen.get(impId);

      if (known === undefined || reading.mib < known.mib) {
        seen.set(impId, { mib: reading.mib, swappedInAtMs: null });

        return;
      }

      if (reading.mib > known.mib) {
        seen.set(impId, { mib: reading.mib, swappedInAtMs: atMs });
      }
    },
    isHolding: (impId, atMs) => {
      const swappedInAtMs = seen.get(impId)?.swappedInAtMs;

      return swappedInAtMs !== undefined && swappedInAtMs !== null && atMs - swappedInAtMs < holdMs;
    },
    forget: (impId) => {
      seen.delete(impId);
    },
  };
}
