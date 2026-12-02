import type { Fallback } from '../imps-contract/types';
import type { RunningVm } from './vm-runtime';

export type WakeOutcome =
  | { readonly kind: 'restored'; readonly vm: RunningVm }
  | { readonly kind: 'booted'; readonly vm: RunningVm; readonly fallback: Fallback };
