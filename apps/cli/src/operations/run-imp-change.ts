import type { Changed, Imp, ImpState } from '@impz/api';
import { waitForImpChange } from '@impz/client/internal';
import type { CommandIO } from '../cli/command-io';
import type { ImpClient } from '../config/create-imp-client';
import { waitWithProgress } from './wait-with-progress';

// the longest that impd keeps one call waiting for the end of its work
const WAIT_SECONDS = 25;

interface Waits {
  readonly waitSeconds: number;
}

interface ImpChange {
  // the saved host of the imp, null for the default one
  readonly host: string | null;
  readonly wanted: ImpState;
  readonly send: (waits: Waits) => Promise<Changed<Imp>>;
}

// Starts, sleeps or stops an imp, and returns it once that is done. Work that outlasts the call
// shows its steps on a terminal.
export async function runImpChange(
  client: Pick<ImpClient, 'imps'> & Parameters<typeof waitWithProgress>[0],
  io: CommandIO,
  change: ImpChange,
): Promise<Imp> {
  const changed = await change.send({ waitSeconds: WAIT_SECONDS });

  return waitForImpChange(client, changed, {
    wanted: change.wanted,
    waitFor: (id) => waitWithProgress(client, io, { id, host: change.host }),
  });
}
