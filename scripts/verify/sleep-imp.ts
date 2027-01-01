import { waitForImpChange } from '@impz/client/internal';
import type { Endpoints } from '@wringer/core';
import { createRunClient } from './create-run-client.ts';

export async function sleepImp(
  endpoints: Endpoints,
  name: string,
): Promise<{ readonly name: string; readonly state: string }> {
  const client = await createRunClient(endpoints);
  const changed = await client.imps.sleep({ name, waitSeconds: 25 });
  const imp = await waitForImpChange(client, changed, { wanted: 'sleeping' });

  return { name: imp.name, state: imp.state };
}
