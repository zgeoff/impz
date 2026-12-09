import { ORPCError } from '@impz/client';
import type { Endpoints } from '@wringer/core';
import { createRunClient } from './create-run-client.ts';

// Reads whether this host takes moves over sets, and asks it to move the imp to itself over one,
// which a host with the setting off refuses before it touches the imp.
export async function tryMoveSet(
  endpoints: Endpoints,
  name: string,
): Promise<{ readonly moveSets: boolean; readonly refused: string }> {
  const operator = await createRunClient(endpoints);
  const info = await operator.system.info();
  const own = await operator.hosts.readKey();

  const refusal = await operator.moves
    .send({ name, to: own.issuer })
    .then(() => 'allowed', readCode);

  return { moveSets: info.features?.moveSets === true, refused: refusal };
}

function readCode(error: unknown): string {
  const code: unknown = error instanceof ORPCError ? error.code : undefined;

  return typeof code === 'string' ? code : 'failed';
}
