import { runArrivalTrial } from './run-arrival-trial';
import type { ArrivalTrialInput } from './run-arrival-trial';

// far past the points of any arrival, so a sweep that never ends fails in place of running on
const MOST_POINTS = 200;

interface ArrivalSweepInput extends Pick<ArrivalTrialInput, 'isAsleep' | 'isGivenUp'> {
  // the part of the points to run, from 0, so that one test stays short
  readonly part: number;
  readonly parts: number;

  // whether each impd that starts after a death dies too, at the point of the same number
  readonly isTwice?: boolean;
}

interface ArrivalSweep {
  // how often impd died in the trial with the most deaths
  readonly mostDeaths: number;

  // what each trial found wrong, after the points that impd died at
  readonly wrong: readonly string[];
}

// Runs one trial for each point of the part, until a move ends before its point
export async function runArrivalSweep(input: Readonly<ArrivalSweepInput>): Promise<ArrivalSweep> {
  const { part, parts, isTwice, ...trialInput } = input;
  const wrong: string[] = [];
  let mostDeaths = 0;

  for (let stopAt = part + 1; stopAt <= MOST_POINTS; stopAt += parts) {
    const trial = await runArrivalTrial({
      ...trialInput,
      stopAt,
      ...(isTwice === true && { stopAgainAt: stopAt }),
    });

    const deaths = trial.deaths.filter((death) => death !== null);

    mostDeaths = Math.max(mostDeaths, deaths.length);

    wrong.push(
      ...trial.wrong.map((each) => `${String(stopAt)}, ${deaths.join(', then ')}: ${each}`),
    );

    if (deaths.length === 0) {
      return { mostDeaths, wrong };
    }
  }

  throw new Error(`the move passed ${String(MOST_POINTS)} points`);
}
