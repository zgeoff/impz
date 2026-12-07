import type { Endpoints } from '@wringer/core';
import { createRunClient } from './create-run-client.ts';

export async function sleepImpById(
  endpoints: Endpoints,
  name: string,
): Promise<{ readonly name: string; readonly state: string }> {
  const client = await createRunClient(endpoints);
  const found = await client.imps.get({ name });
  const imp = await client.imps.sleep({ name: found.id });

  return { name: imp.name, state: imp.state };
}
