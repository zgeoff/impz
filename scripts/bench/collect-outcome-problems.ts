interface UploadOutcome {
  readonly part: string;
  readonly exitCode: number;
  readonly isStored: boolean;
}

// The reasons that a run cannot count: a push that failed, or one that the registry does not hold.
export function collectOutcomeProblems(outcomes: readonly UploadOutcome[]): string[] {
  return outcomes.flatMap((outcome) => {
    if (outcome.exitCode !== 0) {
      return [`the ${outcome.part} push exited ${String(outcome.exitCode)}`];
    }

    return outcome.isStored ? [] : [`the registry does not hold the ${outcome.part} blob`];
  });
}
