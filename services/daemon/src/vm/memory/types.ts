import type { VmHandle } from '../../core/drivers/vm/vm-handle';

export interface GrowRequest {
  readonly vmId: string;
  readonly id: string;
  readonly name: string;
  readonly mib: number;

  // for a guest on the pool: its base memory, and what it has plugged once this grow lands
  readonly pool?: { readonly baseMib: number; readonly toPluggedMib: number };
}

export interface PoolSettleRequest {
  readonly id: string;
  readonly handle: VmHandle;
  readonly baseMib: number;
  readonly pluggedMib: number;
  readonly requestedMib: number;
}

export type SwapSource = 'swap-in' | 'major-faults';

export type GrowReason =
  | { readonly kind: 'low' }
  | { readonly kind: 'swapping'; readonly mibPerS: number; readonly source: SwapSource };
