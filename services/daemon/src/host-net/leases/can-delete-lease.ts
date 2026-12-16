export interface DrainOutcome {
  readonly name: string;
  readonly status: 'done' | 'failed' | 'timed-out';
}

// A release deletes its row only once every drain has finished.
export function canDeleteLease(outcomes: readonly DrainOutcome[]): boolean {
  return outcomes.every((outcome) => outcome.status === 'done');
}
