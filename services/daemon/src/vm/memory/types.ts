export type SwapSource = 'swap-in' | 'major-faults';

export type GrowReason =
  | { readonly kind: 'low' }
  | { readonly kind: 'swapping'; readonly mibPerS: number; readonly source: SwapSource };
