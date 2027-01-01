import { toTagged } from '@zgeoff/std';
import type { ImpFieldSnapshot } from '../../api/types';
import type { EventPosition } from '../../core/events/events';
import type { Refused } from '../../core/tables/refused';
import type { OpenTables } from '../../core/tables/tables';
import type { Trx } from '../../core/tables/types';
import { createEventRecorder } from './create-event-recorder';
import { createSamples } from './create-samples';
import type { SampleDeps } from './create-samples';
import { followEvents } from './follow-events';
import { GENERATED_TABLES } from './generated-tables';
import type { Rows } from './generated-tables';
import { readLogEnd } from './read-log-end';
import { startMetrics } from './start-metrics';
import type { MetricsDeps } from './start-metrics';
import type { ExportedLog } from './types';

interface TelemetryDeps extends Omit<MetricsDeps, 'followPasses' | 'imps'> {
  readonly imps: MetricsDeps['imps'] & SampleDeps['imps'];
  readonly nowMs: () => number;

  // null while no endpoint is set, so the export has nowhere to send to
  readonly flushSpans: (() => Promise<void>) | null;
  readonly events: ExportedLog;
  readonly openTables: OpenTables;
  readonly transact: (write: (trx: Trx) => Promise<void>) => Promise<void | Refused>;
}

const POSITION_ID = 'export';

export function createTelemetry(deps: TelemetryDeps) {
  const tables = deps.openTables<Rows>(GENERATED_TABLES);
  const samples = createSamples(deps);

  const writePosition = async (position: EventPosition): Promise<void> => {
    await deps.transact((trx) => tables.put(trx, 'event_positions', { id: POSITION_ID, position }));
  };

  const readSaved = async () => {
    const [saved] = await tables.select().from('event_positions').list();

    return saved;
  };

  const readPosition = async (): Promise<EventPosition> => {
    const saved = await readSaved();

    if (saved !== undefined) {
      return toTagged<EventPosition>(saved.position);
    }

    const end = await readLogEnd(deps.events);

    await writePosition(end);

    return end;
  };

  const startExport = (flushSpans: () => Promise<void>, from: EventPosition) =>
    followEvents({
      events: deps.events,
      flushSpans,
      from,
      writePosition,
      record: createEventRecorder(),
      logFailure: deps.logFailure,
    });

  return {
    name: 'telemetry' as const,
    loops: [{ name: 'resources', everyMs: 5000, run: samples.runPass }],
    impFields: {
      names: ['resources'],
      present: (imp: Pick<ImpFieldSnapshot, 'id' | 'state' | 'vmID' | 'wakeCount' | 'awakeMs'>) => {
        const sample = samples.findSample(imp);

        return {
          resources: {
            wakeCount: imp.wakeCount,
            awakeMs: imp.awakeMs,
            ...(sample !== undefined && { sample }),
          },
        };
      },
    },

    // a later start with an endpoint then begins at the end of the log
    afterImps: async () => {
      const saved = await readSaved();

      if (deps.flushSpans === null && saved !== undefined) {
        await deps.transact((trx) => tables.remove(trx, 'event_positions', { id: POSITION_ID }));
      }
    },
    open: async () => {
      const flushSpans = deps.flushSpans;

      // what can fail comes before what stays behind: the read, then the metrics, then the follower
      const from = flushSpans === null ? null : await readPosition();
      const stopMetrics = startMetrics({ ...deps, followPasses: samples.followPasses });
      const stopExport = flushSpans && from && startExport(flushSpans, from);

      return async () => {
        stopMetrics();

        await stopExport?.();
      };
    },
  };
}
