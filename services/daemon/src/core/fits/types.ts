import type { EgressPolicy } from '@impz/api';
import type { Refused } from '../tables/refused';

// An imp that a caller asks about, with a create's defaults filled in. A null says that the create
// would pick for itself.
export interface FitAsk {
  readonly name: string | null;
  readonly project: string | null;
  readonly image: string | null;
  readonly memoryMib: number;
  readonly maxMemoryMib: number;
  readonly diskMib: number | null;
  readonly cpuLimit: number | null;
  readonly policy: EgressPolicy | null;
  readonly networks: readonly string[];
}

// Cuts what a rule throws to what its caller may see, as a create's own answer is.
export type ShowError = (error: unknown) => unknown;

// Why a create of this imp would be refused now, by the one rule that this check runs.
export type CheckFit = (ask: FitAsk, showError: ShowError) => Promise<Refused | null>;
