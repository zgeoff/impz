import { getErrorMessage } from '@impz/shared';
import { createTelemetry } from '../features/telemetry/create-telemetry';
import type { ImpDatabase } from '../platform/db/open-database';
import { getImpdLogger } from '../platform/process/get-impd-logger';

type TelemetryDeps = Parameters<typeof createTelemetry>[0];

interface TelemetryCore extends Pick<
  TelemetryDeps,
  'events' | 'flushSpans' | 'openTables' | 'transact'
> {
  readonly db: Pick<ImpDatabase, 'log'>;
  readonly imps: Pick<TelemetryDeps['imps'], 'listImps'>;
  readonly telemetry: Pick<TelemetryDeps, 'readRam' | 'readDiskUse'> &
    Pick<TelemetryDeps['imps'], 'readUsage'>;
}

export function assembleTelemetry(core: TelemetryCore, listParts: TelemetryDeps['listParts']) {
  const { readUsage, ...readings } = core.telemetry;

  return createTelemetry({
    ...readings,
    listParts,
    imps: { listImps: core.imps.listImps, readUsage },
    nowMs: core.db.log.now,
    flushSpans: core.flushSpans,
    events: core.events,
    openTables: core.openTables,
    transact: core.transact,
    logFailure: (error) => {
      getImpdLogger('events').warning('the telemetry export failed: {error}', {
        error: getErrorMessage(error),
      });
    },
  });
}
