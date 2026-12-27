type Rounds = ReadonlyMap<number, { readonly p50: number; readonly samples: number } | null>;

export function formatPairedWake(
  baseline: Rounds | undefined,
  candidate: Rounds | undefined,
  rounds: number,
  samples: number,
): string {
  const changes: number[] = [];

  for (let round = 1; round <= rounds; round += 1) {
    const before = baseline?.get(round);
    const after = candidate?.get(round);

    if (!before || !after || before.p50 <= 0 || after.p50 <= 0) {
      return `inconclusive (invalid pair in round ${String(round)})`;
    }

    if (before.samples !== samples || after.samples !== samples) {
      return `inconclusive (round ${String(round)} needs ${String(samples)} samples per build, got ${String(before.samples)} and ${String(after.samples)})`;
    }

    changes.push((after.p50 - before.p50) / before.p50);
  }

  if (samples < 2) {
    return 'inconclusive (need at least 2 samples per build per round)';
  }

  changes.sort((left, right) => left - right);

  const rank = pickTailCount(rounds);
  const low = changes[rank];
  const high = changes[rounds - 1 - rank];

  if (low === undefined || high === undefined) {
    return 'inconclusive (need at least 6 pairs)';
  }

  const median =
    ((changes[Math.floor((rounds - 1) / 2)] ?? 0) + (changes[Math.floor(rounds / 2)] ?? 0)) / 2;

  const verdict = pickVerdict(low, high);

  return `${formatPercent(median)} (${formatPercent(low)} to ${formatPercent(high)}), ${verdict}`;
}

// For independent pairs the number below the true median is binomial(n, 1/2).
// Drop at most 2.5% probability from each tail for a two-sided sign interval.
function pickTailCount(rounds: number): number {
  let logProbability = -rounds * Math.LN2;
  let tail = Math.exp(logProbability);
  let rank = -1;

  while (tail <= 0.025) {
    rank += 1;
    logProbability += Math.log((rounds - rank) / (rank + 1));
    tail += Math.exp(logProbability);
  }

  return rank;
}

function pickVerdict(low: number, high: number): string {
  if (low > 0) {
    return 'slower';
  }

  if (high < 0) {
    return 'faster';
  }

  return low > -0.1 && high < 0.1 ? 'within 10%' : 'inconclusive';
}

function formatPercent(change: number): string {
  const percent = Math.round(change * 1000) / 10;

  return `${percent > 0 ? '+' : ''}${String(percent)}%`;
}
