import { getErrorMessage } from '@impz/shared';
import type { Log, Stop } from '../../../core/tables/types';
import type { StepResult } from './types';

const FIRST_WAIT_MS = 1000;
const LONGEST_WAIT_MS = 60_000;

export interface TicketLoopDeps {
  readonly runStep: (ticket: string) => Promise<StepResult>;
  readonly listOpen: () => Promise<readonly string[]>;

  // starts work that nobody waits for
  readonly runSoon: (label: string, work: () => Promise<void>) => void;

  // rejects when the signal aborts
  readonly wait: (durationMs: number, signal: Stop) => Promise<void>;

  // aborts when impd stops, which ends the work on every ticket
  readonly stopping: Stop;
  readonly log: Log;
}

export interface TicketLoop {
  readonly trigger: (ticket: string) => void;

  // goes on with every open ticket that nobody works on
  readonly run: () => Promise<void>;
}

interface Work {
  isAskedAgain: boolean;
  wake: AbortController;
}

// Takes each ticket on from its phase one step at a time, and never works on one ticket twice at
// once. A step that fails runs again after a wait that doubles, or at once when somebody asks.
export function createTicketLoop(deps: TicketLoopDeps): TicketLoop {
  const working = new Map<string, Work>();

  const waitForRetry = async (work: Work, failures: number): Promise<void> => {
    const waitMs = Math.min(FIRST_WAIT_MS * 2 ** failures, LONGEST_WAIT_MS);
    const ended = AbortSignal.any([work.wake.signal, deps.stopping]);

    try {
      await deps.wait(waitMs, ended);
    } catch (error) {
      if (!ended.aborted) {
        throw error;
      }
    }
  };

  const runTicket = async (ticket: string, work: Work): Promise<void> => {
    let failures = 0;

    while (!deps.stopping.aborted) {
      work.isAskedAgain = false;

      work.wake = new AbortController();

      try {
        const result = await deps.runStep(ticket);

        failures = 0;

        if (result === 'rest' && !work.isAskedAgain) {
          return;
        }
      } catch (error) {
        if (deps.stopping.aborted) {
          return;
        }

        deps.log.warn('the move {ticket} goes on later: {error}', {
          ticket,
          error: getErrorMessage(error),
        });

        await waitForRetry(work, failures);

        failures += 1;
      }
    }
  };

  const trigger = (ticket: string): void => {
    const current = working.get(ticket);

    if (current !== undefined) {
      current.isAskedAgain = true;

      current.wake.abort();

      return;
    }

    const work: Work = { isAskedAgain: false, wake: new AbortController() };

    working.set(ticket, work);

    deps.runSoon(`move ${ticket}`, async () => {
      try {
        await runTicket(ticket, work);
      } finally {
        working.delete(ticket);
      }
    });
  };

  return {
    trigger,
    run: async () => {
      const open = await deps.listOpen();

      for (const ticket of open) {
        if (!working.has(ticket)) {
          trigger(ticket);
        }
      }
    },
  };
}
