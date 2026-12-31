import { runArrivalTrial } from './run-arrival-trial';
import type { ArrivalTrial, ArrivalTrialInput } from './run-arrival-trial';

// far past the points of any arrival, so a sweep that never ends fails in place of running on
const MOST_POINTS = 200;

interface ArrivalSweepInput extends Pick<ArrivalTrialInput, 'isAsleep' | 'isGivenUp'> {
  // the part of the points to run, from 0, so that one test stays short
  readonly part: number;
  readonly parts: number;

  // Whether each impd that starts after a death dies too: at the point of the same number, or at its
  // last one when it passes fewer.
  readonly isTwice?: boolean;
}

interface ArrivalSweep {
  // how often impd died in a trial, each count once
  readonly deaths: readonly number[];

  // what each trial found wrong, after the points that impd died at
  readonly wrong: readonly string[];
}

// Runs a trial for each point of the part, until a move ends before its point
export async function runArrivalSweep(input: Readonly<ArrivalSweepInput>): Promise<ArrivalSweep> {
  const { part, parts, isTwice, ...trialInput } = input;

  const counts = new Set<number>();

  const wrong: string[] = [];

  for (let stopAt = part + 1; stopAt <= MOST_POINTS; stopAt += parts) {
    const trial =
      isTwice === true
        ? await runTwice({ ...trialInput, stopAt })
        : await runArrivalTrial({ ...trialInput, stopAt });

    const deaths = trial.deaths.filter((death) => death !== null);

    wrong.push(
      ...trial.wrong.map((each) => `${String(stopAt)}, ${deaths.join(', then ')}: ${each}`),
    );

    if (deaths.length === 0) {
      return { deaths: [...counts], wrong };
    }

    counts.add(deaths.length);
  }

  throw new Error(`the move passed ${String(MOST_POINTS)} points`);
}

// The number of points after a restart differs by a few from run to run, so this takes the last one
// it saw until impd dies there. That number falls each time, so the runs end.
async function runTwice(input: Readonly<ArrivalTrialInput>): Promise<ArrivalTrial> {
  const wrong: string[] = [];

  let trial = await runArrivalTrial({ ...input, stopAgainAt: input.stopAt });

  while (trial.deaths[0] !== null && trial.deaths[1] === null && trial.pointsAfterDeath > 0) {
    wrong.push(...trial.wrong);

    trial = await runArrivalTrial({ ...input, stopAgainAt: trial.pointsAfterDeath });
  }

  return { ...trial, wrong: [...wrong, ...trial.wrong] };
}
