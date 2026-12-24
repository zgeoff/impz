import { getErrorMessage } from '@impz/shared';
import type { MovesNeeds, StepResult } from './types';

const FIRST_WAIT_MS = 1000;
const LONGEST_WAIT_MS = 60_000;

type LoopNeeds = Pick<MovesNeeds, 'runSoon' | 'wait' | 'writeLog'>;

// Takes a ticket one step on at a time, and never works on one ticket twice at once. A step that
// throws is tried again after a wait that doubles.
export function createTicketLoop(
  needs: LoopNeeds,
  runStep: (id: string) => Promise<StepResult>,
): (id: string) => void {
  const working = new Map<string, { isAskedAgain: boolean }>();

  const runTicket = async (id: string): Promise<void> => {
    const state = { isAskedAgain: false };
    let failures = 0;

    working.set(id, state);

    for (;;) {
      state.isAskedAgain = false;

      try {
        const result = await runStep(id);

        failures = 0;

        if (result === 'wait' && !state.isAskedAgain) {
          working.delete(id);

          return;
        }
      } catch (error) {
        needs.writeLog('the move {ticket} goes on later: {error}', {
          ticket: id,
          error: getErrorMessage(error),
        });

        await needs.wait(Math.min(FIRST_WAIT_MS * 2 ** failures, LONGEST_WAIT_MS));

        failures += 1;
      }
    }
  };

  return (id) => {
    const state = working.get(id);

    if (state !== undefined) {
      state.isAskedAgain = true;

      return;
    }

    needs.runSoon(`move ${id}`, () => runTicket(id));
  };
}
