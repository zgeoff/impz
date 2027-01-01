import type { Operation } from '@impz/durable';
import { match } from 'ts-pattern';
import type { WorkState } from '../core/events/types';

// The first operation of a caller's work, standing as the whole work does. A wake whose memory
// doesn't load fails, and its work goes on to a cold boot. Null for work that stands as its operation
// does, and for work from before impd started.
export function toWorkedOperation(operation: Operation, work: WorkState | null): Operation {
  if (operation.state === 'queued' || operation.state === 'running') {
    return operation;
  }

  return match(work)
    .with(null, () => withoutDetail(operation))
    .with({ state: 'running' }, (): Operation => ({
      ...operation,
      state: 'running',
      error: null,
      endedAt: null,
    }))
    .with({ state: 'succeeded' }, (succeeded): Operation => ({
      ...operation,
      state: 'succeeded',
      error: null,
      endedAt: succeeded.endedAtMs,
    }))
    .with({ state: 'failed' }, (failed): Operation => ({
      ...operation,
      state: 'failed',
      endedAt: failed.endedAtMs,
      error: { code: failed.code, message: failed.message },
    }))
    .exhaustive();
}

// a step that threw keeps the text of its error, which is for the log alone
function withoutDetail(operation: Operation): Operation {
  return operation.error?.code === 'step_failed'
    ? {
        ...operation,
        error: { code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' },
      }
    : operation;
}
