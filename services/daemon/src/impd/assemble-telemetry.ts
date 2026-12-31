import { getErrorMessage } from '@impz/shared';
import { makeReadEvents } from '../core/events/make-read-events';
import { createTelemetry } from '../features/telemetry/create-telemetry';
import type { ImpDatabase } from '../platform/db/open-database';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { toLifeEvent } from './to-life-event';

type TelemetryDeps = Parameters<typeof createTelemetry>[0];

interface TelemetryCore extends Pick<
  TelemetryDeps,
  'flushSpans' | 'openTables' | 'transact' | 'imps'
> {
  readonly transactions: Parameters<typeof makeReadEvents>[0];
  readonly db: Pick<ImpDatabase, 'log'>;
  readonly telemetry: Pick<TelemetryDeps, 'readRam' | 'readDiskUse' | 'subscribeResources'>;
}

export function assembleTelemetry(core: TelemetryCore, listParts: TelemetryDeps['listParts']) {
  return createTelemetry({
    ...core.telemetry,
    listParts,
    imps: core.imps,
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
