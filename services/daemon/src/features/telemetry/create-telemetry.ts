import { toTagged } from '@zgeoff/std';
import type { EventPosition } from '../../core/events/events';
import type { Refused } from '../../core/tables/refused';
import type { OpenTables } from '../../core/tables/tables';
import type { Trx } from '../../core/tables/types';
import { createEventRecorder } from './create-event-recorder';
import { followEvents } from './follow-events';
import { GENERATED_TABLES } from './generated-tables';
import type { Rows } from './generated-tables';
import { readLogEnd } from './read-log-end';
import type { ExportedLog } from './types';

interface TelemetryDeps {
  // whether an endpoint is set, so the export has somewhere to send to
  readonly isExporting: boolean;
  readonly events: ExportedLog;
  readonly openTables: OpenTables;
  readonly transact: (write: (trx: Trx) => Promise<void>) => Promise<void | Refused>;
  readonly logFailure: (error: unknown) => void;
}

const POSITION_ID = 'export';

export function createTelemetry(deps: TelemetryDeps) {
  const tables = deps.openTables<Rows>(GENERATED_TABLES);

  const writePosition = async (position: EventPosition): Promise<void> => {
    await deps.transact((trx) => tables.put(trx, 'event_positions', { id: POSITION_ID, position }));
  };

  const readPosition = async (): Promise<EventPosition> => {
    const [saved] = await tables.select().from('event_positions').list();

    if (saved !== undefined) {
      return toTagged<EventPosition>(saved.position);
    }

    const end = await readLogEnd(deps.events);

    await writePosition(end);

    return end;
  };

  const startExport = async () =>
    followEvents({
      events: deps.events,
      from: await readPosition(),
      writePosition,
      record: createEventRecorder(),
      logFailure: deps.logFailure,
    });

  return {
    name: 'telemetry' as const,

    // a later start with an endpoint then begins at the end of the log
    afterImps: async () => {
      if (!deps.isExporting) {
        await deps.transact((trx) => tables.remove(trx, 'event_positions', { id: POSITION_ID }));
      }
    },
    open: () => (deps.isExporting ? startExport() : Promise.resolve(undefined)),
  };
}
