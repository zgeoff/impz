import { getErrorMessage } from '@impz/shared';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { isPeerOutage } from './is-peer-outage';
import type { SetMoveReceiveParts } from './types';

const OUTAGE_WAIT_FIRST_MS = 250;
const OUTAGE_WAIT_LONGEST_MS = 2000;

// A sender whose impd restarts drops the receiver's connections, so a call that meets an outage
// runs again until the sender's first-read deadline, the limit the wait for its set keeps too
export async function runThroughSenderOutage<T>(
  deps: Readonly<{ parts: Pick<SetMoveReceiveParts, 'now' | 'wait'> }>,
  row: Pick<MoveTicketRow, 'id' | 'name' | 'stream_by'>,
  signal: AbortSignal,
  run: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (signal.aborted || !isPeerOutage(error) || deps.parts.now() > row.stream_by) {
        throw error;
      }

      getImpdLogger('move')
        .with({ imp: row.name })
        .warning('a call to the sender of set move/{ticketId} will retry: {error}', {
          ticketId: row.id,
          error: getErrorMessage(error),
        });

      const waitMs = Math.min(OUTAGE_WAIT_FIRST_MS * 2 ** attempt, OUTAGE_WAIT_LONGEST_MS);

      await deps.parts.wait(waitMs, signal);

      if (deps.parts.now() > row.stream_by) {
        throw error;
      }
    }
  }
}
