import { runRestoreTrial } from './run-restore-trial';
import type { RestoreTrial, RestoreTrialInput } from './run-restore-trial';

// far past the points of any restore, so a sweep that never ends fails in place of running on
const MOST_POINTS = 200;

interface SweepPart {
  readonly index: number;
  readonly count: number;
}

interface RestoreSweepInput extends Omit<RestoreTrialInput, 'stopAt'> {
  // The part of the points to run, such as { index: 0, count: 8 }, so that one test stays short
  readonly part: SweepPart;
}

// Runs one trial for each point of the part, until a restore ends before its point
export async function runRestoreSweep(input: Readonly<RestoreSweepInput>): Promise<RestoreTrial[]> {
  const { part, ...trialInput } = input;
  const trials: RestoreTrial[] = [];

  for (let stopAt = part.index + 1; stopAt <= MOST_POINTS; stopAt += part.count) {
    const trial = await runRestoreTrial({ ...trialInput, stopAt });

    if (trial.label === null) {
      return trials;
    }

    trials.push(trial);
  }

  throw new Error(`the restore passed ${String(MOST_POINTS)} points`);
}
