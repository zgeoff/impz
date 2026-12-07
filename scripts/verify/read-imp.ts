import type { Endpoints } from '@wringer/core';
import { createRunClient } from './create-run-client.ts';

// Reads the imp by the text a caller names it with, such as `project/name`, as an operator with
// the root token.
export async function readImp(
  endpoints: Endpoints,
  reference: string,
): Promise<{
  readonly name: string;
  readonly project: string | null;
  readonly labels: Readonly<Record<string, string>>;
  readonly url: string;
}> {
  const client = await createRunClient(endpoints);
  const imp = await client.imps.get({ name: reference });

  return {
    name: imp.name,
    project: imp.project ?? null,
    labels: imp.labels ?? {},
    url: imp.url,
  };
}
