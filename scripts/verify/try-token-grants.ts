import { ORPCError, createImpClient } from '@impz/client';
import type { Endpoints } from '@wringer/core';
import { toSettledResult } from '@zgeoff/std';
import { createRunClient } from './create-run-client.ts';
import { parseRunEndpoints } from './run-endpoints.ts';

const TOKEN_NAME = 'wv-grants';

// Makes a token with one exec grant on a names selector, lists the imps with it, asks it for an imp
// outside the selector, and deletes the token. A token left by an earlier run is deleted first.
export async function tryTokenGrants(
  endpoints: Endpoints,
  covered: string,
  outside: string,
): Promise<{
  readonly grants: readonly unknown[];
  readonly listed: readonly string[];
  readonly outside: string;
  readonly deleted: boolean;
}> {
  const operator = await createRunClient(endpoints);

  await operator.tokens.remove({ name: TOKEN_NAME }).catch(ignoreMissing);

  const made = await operator.tokens.create({
    name: TOKEN_NAME,
    grants: [{ scope: 'exec', on: { names: [covered] } }],
  });

  const holder = createImpClient({ url: parseRunEndpoints(endpoints).web, token: made.secret });

  const listed = await holder.imps.list();
  const reached = await toSettledResult(holder.imps.get({ name: outside }));

  await operator.tokens.remove({ name: TOKEN_NAME });

  return {
    grants: made.token.grants ?? [],
    listed: listed.map((imp) => imp.name),
    outside: reached.status === 'fulfilled' ? 'allowed' : readCode(reached.reason),
    deleted: true,
  };
}

function ignoreMissing(error: unknown): void {
  if (!(error instanceof ORPCError && error.code === 'NOT_FOUND')) {
    throw error;
  }
}

function readCode(error: unknown): string {
  const code: unknown = error instanceof ORPCError ? error.code : undefined;

  return typeof code === 'string' ? code : 'failed';
}
