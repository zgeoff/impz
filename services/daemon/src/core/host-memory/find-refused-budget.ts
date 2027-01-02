import { RefusalError } from '../errors/refusal-error';
import { findBudgetDetails } from './build-budget-refusal';
import type { RamBudgetName } from './build-budget-refusal';

// The budget that had no room for the work that threw this; null for any other failure.
export function findRefusedBudget(error: unknown): RamBudgetName | null {
  return error instanceof RefusalError ? (findBudgetDetails(error.refusal)?.budget ?? null) : null;
}
