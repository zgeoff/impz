import { getLowMib } from '../backends/firecracker/resolve-max-memory-mib';
import type { GuestMemory } from '../backends/firecracker/vm-runner';
import type { GrowReason, SwapSource } from './types';

export interface SwappingRate {
  readonly mibPerS: number;
  readonly source: SwapSource;
}

export function pickGrowReason(
  memory: Readonly<Pick<GuestMemory, 'totalMib' | 'availableMib'>>,
  swapping: Readonly<SwappingRate> | null,
): GrowReason | null {
  if (memory.availableMib < getLowMib(memory.totalMib)) {
    return { kind: 'low' };
  }

  if (swapping !== null) {
    return { kind: 'swapping', ...swapping };
  }

  return null;
}
