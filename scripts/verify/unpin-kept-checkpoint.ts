import { ORPCError } from '@impz/client';
import type { Endpoints } from '@wringer/core';
import { createRunClient } from './create-run-client.ts';

// Drops every pin of a kept checkpoint. One that is already gone counts as released, so a journey
// that stopped halfway can run its last step again.
export async function unpinKeptCheckpoint(
  endpoints: Endpoints,
  checkpoint: string,
): Promise<{ readonly released: string; readonly existed: boolean }> {
  const client = await createRunClient(endpoints);

  try {
    await client.checkpoints.unpinKept({ checkpoint });
  } catch (error) {
    if (error instanceof ORPCError && error.code === 'NOT_FOUND') {
      return { released: checkpoint, existed: false };
    }

    throw error;
  }

  return { released: checkpoint, existed: true };
}
