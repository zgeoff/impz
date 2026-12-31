import { getErrorMessage } from '@impz/shared';
import { makeReadEvents } from '../core/events/make-read-events';
import { createTelemetry } from '../features/telemetry/create-telemetry';
import type { ImpDatabase } from '../platform/db/open-database';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { toLifeEvent } from './to-life-event';

interface TelemetryCore extends Pick<
  Parameters<typeof createTelemetry>[0],
  'flushSpans' | 'openTables' | 'transact'
> {
  readonly transactions: Parameters<typeof makeReadEvents>[0];
  readonly db: Pick<ImpDatabase, 'log'>;
}

export function assembleTelemetry(core: TelemetryCore) {
  return createTelemetry({
    flushSpans: core.flushSpans,
    events: {
      read: makeReadEvents(core.transactions, toLifeEvent),
      follow: (listener) =>
        core.db.log.subscribe(() => {
          listener();
        }),
    },
    openTables: core.openTables,
    transact: core.transact,
    logFailure: (error) => {
      getImpdLogger('events').warning('the telemetry export failed: {error}', {
        error: getErrorMessage(error),
      });
    },
  });
}
