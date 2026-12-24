import { runMoveTrial } from './run-move-trial';
import type { MoveTrial, MoveTrialInput } from './run-move-trial';

// far past the points of any move, so a sweep that never ends fails in place of running on
const MOST_POINTS = 200;

interface SweepPart {
  readonly index: number;
  readonly count: number;
}

interface MoveSweepInput extends Pick<MoveTrialInput, 'victim' | 'stopAgainAt'> {
  // the part of the points to run, such as { index: 0, count: 8 }, so that one test stays short
  readonly part: SweepPart;
}

// Runs one trial for each point of the part, until a move ends before its point
export async function runMoveSweep(input: Readonly<MoveSweepInput>): Promise<MoveTrial[]> {
  const { part, ...trialInput } = input;
  const trials: MoveTrial[] = [];

  for (let stopAt = part.index + 1; stopAt <= MOST_POINTS; stopAt += part.count) {
    const trial = await runMoveTrial({ ...trialInput, stopAt });

    if (trial.label === null) {
      return trials;
    }

    trials.push(trial);
  }

  throw new Error(`the move passed ${String(MOST_POINTS)} points`);
}
