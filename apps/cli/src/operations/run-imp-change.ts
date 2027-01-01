import type { Changed, UpdateResult } from '@impz/api';
import { waitForImpChange } from '@impz/client/internal';
import type { CommandIO } from '../cli/command-io';
import type { ImpClient } from '../config/create-imp-client';
import { WAIT_SECONDS } from './constants';
import { waitWithProgress } from './wait-with-progress';

interface Waits {
  readonly waitSeconds: number;
}

interface ImpChange {
  // the saved host of the imp, null for the default one
  readonly host: string | null;
  readonly send: (waits: Waits) => Promise<Changed<UpdateResult>>;
}

// Starts, sleeps, stops, updates or restores an imp, and returns it once that is done. Work that
// outlasts the call shows its steps on a terminal.
export async function runImpChange(
  client: Pick<ImpClient, 'imps'> & Parameters<typeof waitWithProgress>[0],
  io: CommandIO,
  change: ImpChange,
): Promise<UpdateResult> {
  const changed = await change.send({ waitSeconds: WAIT_SECONDS });

  return waitForImpChange(client, changed, {
    waitFor: (id) => waitWithProgress(client, io, { id, host: change.host }),
  });
}
