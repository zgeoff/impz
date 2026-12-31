import { runMoveTrial } from './run-move-trial';
import type { MoveTrial, MoveTrialInput } from './run-move-trial';

interface MoveSweepInput extends Pick<MoveTrialInput, 'victim' | 'state' | 'givenUpAt'> {
  // the part of the points to run, from 0, so that one test stays short
  readonly part: number;
  readonly parts: number;

  // A point a few past the last one of this move, whose number of points differs a little from run
  // to run. Part 0 checks that the move ends before it.
  readonly endPoint: number;

  // Whether each impd that starts after a death dies too: at the point of the same number, or at its
  // last one when it passes fewer.
  readonly isTwice?: boolean;
}

interface MoveSweep {
  // how often the host died in a trial, each count once
  readonly deaths: readonly number[];

  // what each trial found wrong, after the points that the host died at
  readonly wrong: readonly string[];
}

// Runs a trial for each point of the part, until a move ends before its point
export async function runMoveSweep(input: Readonly<MoveSweepInput>): Promise<MoveSweep> {
  const { part, parts, endPoint, isTwice, ...trialInput } = input;

  const counts = new Set<number>();

  const wrong: string[] = [];

  if (part === 0) {
    const whole = await runMoveTrial({ ...trialInput, stopAt: endPoint });

    wrong.push(...whole.wrong);

    if (whole.deaths[0] !== null) {
      wrong.push(`the move has a point ${String(endPoint)}, so the sweep misses its last ones`);
    }
  }

  for (let stopAt = part + 1; stopAt < endPoint; stopAt += parts) {
    const trial =
      isTwice === true
        ? await runTwice({ ...trialInput, stopAt })
        : await runMoveTrial({ ...trialInput, stopAt });

    const deaths = trial.deaths.filter((death) => death !== null);

    wrong.push(
      ...trial.wrong.map((each) => `${String(stopAt)}, ${deaths.join(', then ')}: ${each}`),
    );

    if (deaths.length === 0) {
      break;
    }

    counts.add(deaths.length);
  }

  return { deaths: [...counts], wrong };
}

// The number of points after a restart differs by a few from run to run, so this takes the last one
// it saw until the host dies there. That number falls each time, so the runs end.
async function runTwice(input: Readonly<MoveTrialInput>): Promise<MoveTrial> {
  const wrong: string[] = [];

  let trial = await runMoveTrial({ ...input, stopAgainAt: input.stopAt });

  while (trial.deaths[0] !== null && trial.deaths[1] === null && trial.pointsAfterDeath > 0) {
    wrong.push(...trial.wrong);

    trial = await runMoveTrial({ ...input, stopAgainAt: trial.pointsAfterDeath });
  }

  return { ...trial, wrong: [...wrong, ...trial.wrong] };
}
