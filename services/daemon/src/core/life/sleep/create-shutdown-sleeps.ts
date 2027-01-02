import type { ImpDatabase } from '../../../platform/db/open-database';
import { buildStoppingRefusal } from '../../errors/build-stopping-refusal';
import { RefusalError } from '../../errors/refusal-error';
import type { MemoryAdmission } from '../../host-memory/memory-admission';
import { listImps } from '../../rows/list-imps';
import { buildRefused } from '../../tables/refused';
import type { ImpTurns } from '../../turns/create-imp-turns';
import type { SleepAttempts } from './create-sleep-attempts';

interface ShutdownSleepsDeps {
  readonly db: ImpDatabase;
  readonly admission: Pick<MemoryAdmission, 'stop'>;
  readonly turns: Pick<ImpTurns, 'stopAdmission' | 'withShutdownTurns'>;
  readonly sleepForShutdown: SleepAttempts['sleepForShutdown'];
  readonly stopVMStarts: () => void;
}

export interface ShutdownSleeps {
  // turns away whoever asks for a turn or for memory from now on
  readonly stopAdmission: () => void;
  readonly sleepAllImps: () => Promise<void>;
}

export function createShutdownSleeps(deps: Readonly<ShutdownSleepsDeps>): ShutdownSleeps {
  return {
    stopAdmission: () => {
      deps.admission.stop(new RefusalError(buildStoppingRefusal()));
      deps.turns.stopAdmission();
    },
    sleepAllImps: async () => {
      deps.stopVMStarts();

      const imps = await listImps(deps.db);

      await deps.turns.withShutdownTurns(imps, async (imp) => {
        const refusal = await deps.sleepForShutdown(imp);

        if (refusal !== null) {
          throw new RefusalError(
            buildRefused(
              'SERVICE_UNAVAILABLE',
              `imp ${imp.name} could not sleep: ${refusal.message}`,
            ),
          );
        }
      });
    },
  };
}
