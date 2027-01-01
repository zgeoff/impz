import type { Endpoints } from '@wringer/core';
import { createRunClient } from './create-run-client.ts';

// The checkpoints that a pin keeps after their imp was destroyed, as the host operator reads them.
export async function listKeptCheckpoints(endpoints: Endpoints): Promise<{
  readonly checkpoints: readonly {
    readonly id: string;
    readonly originImpID: string;
    readonly pinned: boolean;
  }[];
}> {
  const client = await createRunClient(endpoints);
  const kept = await client.checkpoints.listKept();

  return {
    checkpoints: kept.map((checkpoint) => ({
      id: checkpoint.id,
      originImpID: checkpoint.originImpID,
      pinned: checkpoint.pinned,
    })),
  };
}
