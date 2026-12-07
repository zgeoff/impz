import type { MovePlan } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { ImpRecord } from '../../platform/db/list-imps';
import { getImpdLogger } from '../../platform/process/get-impd-logger';

// `Held` is the imp as the lock hands it over after the stop
interface HaltedMark<Held> {
  readonly imp: Pick<ImpRecord, 'name' | 'state'>;
  readonly stopped: Held;
  readonly force: boolean;

  // marks the stopped imp as sending, and records whether the move halted it
  readonly writeMark: (isHalted: boolean) => Promise<MovePlan>;
  readonly removeMark: () => Promise<void>;
}

// Marks an imp that a move stopped. A failure takes the mark off and starts the imp again when the
// move was the one that stopped it.
export async function writeHaltedMark<Held>(
  deps: Readonly<{
    imps: {
      readonly endForcedLeases: (imp: Held) => Promise<unknown>;
      readonly requireRunningImp: (imp: Held) => Promise<unknown>;
    };
  }>,
  halted: Readonly<HaltedMark<Held>>,
): Promise<MovePlan> {
  const isHalted = halted.imp.state === 'running';

  try {
    const plan = await halted.writeMark(isHalted);

    if (halted.force) {
      await deps.imps.endForcedLeases(halted.stopped);
    }

    return plan;
  } catch (error) {
    await halted.removeMark();

    if (isHalted) {
      await deps.imps.requireRunningImp(halted.stopped).catch((startError: unknown) => {
        getImpdLogger('move')
          .with({ imp: halted.imp.name })
          .warning('could not start it again: {error}', { error: getErrorMessage(startError) });
      });
    }

    throw error;
  }
}
