import { buildRefused } from '@impz/daemon/host/core/refused';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { Parked } from '../core';
import type { Turns } from './create-turns';

interface Ended {
  readonly kind: 'ended';
}

interface Unsettled {
  readonly kind: 'unsettled';
  readonly why: string;
}

// impd is stopping. The work stays open as it is, and the next start goes on with it.
interface Cut {
  readonly kind: 'cut';
}

// One go at an operation, from where its record says. It throws, or says "unsettled", when a step or
// an undo could not be settled.
export type Attempt = () => Promise<Ended | Unsettled | Cut>;

export interface LifeWork {
  readonly operationID: string;
  readonly impID: string;
  readonly attempt: Attempt;

  // its row says parked, and this impd knows its steps
  readonly isParked: boolean;
}

export interface Parking {
  // For a call on a hold, inside its turn. A refusal means that the work is parked: the hold ends
  // with its callback, so the turn is given back then.
  readonly settle: (work: LifeWork) => Promise<Refused | null>;

  // at a start: takes the turn, and gives it back when the work has ended or is parked
  readonly recover: (work: LifeWork) => Promise<Refused | null>;

  // every minute, for work that a step or an undo left open; never waits for the turn
  readonly tryAgain: (work: LifeWork) => Promise<Refused | null | 'busy'>;

  // what openGuest, and each call on a hold but "remove", ask first
  readonly readRefusal: (impID: string) => Refused | null;
}

export interface ParkingDeps {
  readonly turns: Pick<Turns, 'runInTurn' | 'tryRunInTurn'>;

  // stores "parked" on the operation, and null when it goes on
  readonly writeParked: (operationID: string, parked: Parked | null) => Promise<void>;
  readonly pause: () => Promise<void>;
}

const TRIES = 3;

export function createParking(deps: ParkingDeps): Parking {
  const parked = new Map<string, Refused>();

  const settle: Parking['settle'] = async (work) => {
    let why = '';

    for (let tries = 0; tries < TRIES; tries += 1) {
      if (tries > 0) {
        await deps.pause();
      }

      const said = await runAttempt(work.attempt);

      if (said.kind === 'ended') {
        if (parked.delete(work.impID)) {
          await deps.writeParked(work.operationID, null);
        }

        return null;
      }

      if (said.kind === 'cut') {
        return buildRefused(
          'SERVICE_UNAVAILABLE',
          'impd is stopping; the work goes on at the next start',
        );
      }

      why = said.why;
    }

    const refusal = buildRefused(
      'PARKED',
      `Work on this imp can't go on: ${why}. Only a removal works on it until then.`,
      { operationID: work.operationID },
    );

    parked.set(work.impID, refusal);

    await deps.writeParked(work.operationID, { why });

    return refusal;
  };

  return {
    settle,
    recover: (work) =>
      deps.turns.runInTurn(work.impID, async () => {
        // it goes on now, and its readers see that
        if (work.isParked) {
          await deps.writeParked(work.operationID, null);
        }

        return settle(work);
      }),
    tryAgain: (work) => deps.turns.tryRunInTurn(work.impID, () => settle(work)),
    readRefusal: (impID) => parked.get(impID) ?? null,
  };
}

async function runAttempt(attempt: Attempt): Promise<Ended | Unsettled | Cut> {
  try {
    return await attempt();
  } catch (error) {
    return { kind: 'unsettled', why: String(error) };
  }
}
