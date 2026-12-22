import { ORPCError } from '@impz/client';
import type { Endpoints } from '@wringer/core';
import { toSettledResult } from '@zgeoff/std';
import { createRunClient } from './create-run-client.ts';

// Reads whether this host takes moves over sets, and asks it to move the imp to a host it does not
// trust, which it refuses before it touches the imp.
export async function tryMoveSet(
  endpoints: Endpoints,
  name: string,
): Promise<{ readonly moveSets: boolean; readonly refused: string; readonly message: string }> {
  const operator = await createRunClient(endpoints);
  const info = await operator.system.info();
  const sent = await toSettledResult(operator.moves.send({ name, to: 'wv-untrusted-host' }));

  const refusal =
    sent.status === 'fulfilled' ? { refused: 'allowed', message: '' } : readRefusal(sent.reason);

  return { moveSets: info.features?.moveSets === true, ...refusal };
}

function readRefusal(error: unknown): { readonly refused: string; readonly message: string } {
  if (error instanceof ORPCError) {
    return {
      refused: typeof error.code === 'string' ? error.code : 'failed',
      message: error.message,
    };
  }

  return { refused: 'failed', message: error instanceof Error ? error.message : String(error) };
}
