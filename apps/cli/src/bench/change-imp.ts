import type { Imp } from '@impz/api';
import { waitForImpChange } from '@impz/client/internal';
import type { ImpClient } from '../config/create-imp-client';

const WAIT_SECONDS = 25;
const WANTED = { start: 'running', wake: 'running', sleep: 'sleeping', stop: 'stopped' } as const;

// Runs one call of the bench to its end, in a single request unless it takes long, so a timed step
// counts the work and not a second call.
export async function changeImp(
  client: ImpClient,
  action: keyof typeof WANTED,
  name: string,
): Promise<Imp> {
  const isForced = action === 'sleep' || action === 'stop';

  const changed = isForced
    ? await client.imps[action]({ name, force: true, waitSeconds: WAIT_SECONDS })
    : await client.imps[action]({ name, waitSeconds: WAIT_SECONDS });

  return waitForImpChange(client, changed, { wanted: WANTED[action] });
}
