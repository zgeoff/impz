import { ORPCError, readErrorStatus } from '@impz/client';
import type { Endpoints } from '@wringer/core';
import { isRecord } from '@zgeoff/std';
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

  if (!(error instanceof ORPCError)) {
    return { refused: 'failed', keys: [] };
  }

  const code: unknown = error.code;
  const data: unknown = error.data;

  return {
    refused: typeof code === 'string' ? code : 'failed',
    keys: code === 'BAD_REQUEST' && readErrorStatus(error) === 400 ? readKeys(data) : [],
  };
}

function readKeys(data: unknown): string[] {
  const issues = isRecord(data) ? data['issues'] : undefined;

  if (!Array.isArray(issues)) {
    return [];
  }

  return issues.flatMap((issue: unknown) => {
    if (!isRecord(issue)) {
      return [];
    }

    const path = issue['path'];

    if (path !== undefined && (!Array.isArray(path) || path.length > 0)) {
      return [];
    }

    const keys = issue['keys'];

    if (Array.isArray(keys)) {
      return keys.filter((key: unknown): key is string => typeof key === 'string');
    }

    return path !== undefined && issue['message'] === 'Unrecognized key: "scopes"'
      ? ['scopes']
      : [];
  });
}
