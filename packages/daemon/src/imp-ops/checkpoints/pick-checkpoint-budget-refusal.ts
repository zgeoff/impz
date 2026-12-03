export interface CheckpointBudget {
  readonly maxCount: number;
  readonly maxBytes: number;
}

export interface CheckpointBudgetRefusal {
  readonly budget: 'count' | 'bytes';
  readonly limit: number;
  readonly used: number;
  readonly requested: number;
}

// A limit of 0 is off. The count is checked first, so a refusal names the budget a user can
// relieve by deleting a checkpoint.
export function pickCheckpointBudgetRefusal(
  held: Readonly<{ count: number; bytes: number }>,
  budget: Readonly<CheckpointBudget>,
  requestedBytes: number,
): CheckpointBudgetRefusal | null {
  if (budget.maxCount > 0 && held.count + 1 > budget.maxCount) {
    return { budget: 'count', limit: budget.maxCount, used: held.count, requested: 1 };
  }

  if (budget.maxBytes > 0 && held.bytes + requestedBytes > budget.maxBytes) {
    return {
      budget: 'bytes',
      limit: budget.maxBytes,
      used: held.bytes,
      requested: requestedBytes,
    };
  }

  return null;
}
