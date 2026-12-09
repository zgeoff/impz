import { ORPCError } from '@impz/client';
import type { Endpoints } from '@wringer/core';
import { createRunClient } from './create-run-client.ts';

// Reads an imp with a field that `imps.get` does not define, and reports the code of the refusal
// with the keys that it names.
export async function tryUnknownField(endpoints: Endpoints): Promise<{
  readonly refused: string;
  readonly keys: readonly string[];
}> {
  const operator = await createRunClient(endpoints);

  const input = { name: 'wv-unknown-field', scopes: { kind: 'github-app' } };

  const [outcome] = await Promise.allSettled([operator.imps.get(input)]);

  if (outcome.status === 'fulfilled') {
    return { refused: 'allowed', keys: [] };
  }

  const error: unknown = outcome.reason;

  return error instanceof ORPCError
    ? { refused: error.code, keys: readKeys(error.data) }
    : { refused: 'failed', keys: [] };
}

function readKeys(data: unknown): string[] {
  const issues: unknown =
    typeof data === 'object' && data !== null && 'issues' in data ? data.issues : [];

  return Array.isArray(issues)
    ? issues.flatMap((issue: unknown) =>
        typeof issue === 'object' && issue !== null && 'keys' in issue && Array.isArray(issue.keys)
          ? issue.keys.filter((key: unknown) => typeof key === 'string')
          : [],
      )
    : [];
}
