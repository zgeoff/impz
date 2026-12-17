import { getErrorMessage } from '@impz/shared';
import type { MoveTicketRow } from '../../platform/db/read-move-ticket';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import type { ArtifactSets } from '../artifact-sets/types';
import { isPeerOutage } from './is-peer-outage';
import type { SetMoveReceiveParts } from './types';

const OUTAGE_WAIT_FIRST_MS = 250;
const OUTAGE_WAIT_LONGEST_MS = 2000;

interface ReadSetDeps {
  readonly sets: Pick<ArtifactSets, 'fetchSet'>;
  readonly parts: Pick<SetMoveReceiveParts, 'now' | 'wait'>;
}

// A sender whose impd restarts drops the fetch's connection, so an outage tries again until the
// sender's first-read deadline, the limit the wait for its set keeps too
export async function readSetFromSender(
  deps: Readonly<ReadSetDeps>,
  row: Pick<MoveTicketRow, 'id' | 'name' | 'stream_by'>,
  request: Parameters<ArtifactSets['fetchSet']>[0],
  signal: AbortSignal,
): ReturnType<ArtifactSets['fetchSet']> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await deps.sets.fetchSet(request);
    } catch (error) {
      if (signal.aborted || !isPeerOutage(error) || deps.parts.now() > row.stream_by) {
        throw error;
      }

      getImpdLogger('move')
        .with({ imp: row.name })
        .warning('the fetch of set move/{ticketId} will retry: {error}', {
          ticketId: row.id,
          error: getErrorMessage(error),
        });

      const waitMs = Math.min(OUTAGE_WAIT_FIRST_MS * 2 ** attempt, OUTAGE_WAIT_LONGEST_MS);

      await deps.parts.wait(waitMs, signal);
    }
  }
}
