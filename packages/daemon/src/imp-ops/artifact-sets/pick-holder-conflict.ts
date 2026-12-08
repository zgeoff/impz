import type { Operation } from '@impz/durable';
import * as z from 'zod';
import { ARTIFACT_PUBLISH_KIND } from './constants';

const HolderParamsSchema = z.object({ holder: z.string() });

interface PublishingHolder {
  readonly operationId: string;
  readonly holder: string;
}

// Another publish that holds the same holder and has not settled, or null. A publish's undo drops
// the holder rows it wrote, so no other publish may rely on those rows until it settles.
export function pickHolderConflict(
  operations: readonly Operation[],
  self: PublishingHolder,
): Operation | null {
  return (
    operations.find((operation) => {
      const params = HolderParamsSchema.safeParse(operation.params);
      const hold = operation.steps.find((step) => step.name === 'hold');

      return (
        operation.kind === ARTIFACT_PUBLISH_KIND &&
        operation.id !== self.operationId &&
        operation.state === 'running' &&
        params.success &&
        params.data.holder === self.holder &&
        hold?.state === 'succeeded' &&
        hold.undoneAt === null
      );
    }) ?? null
  );
}
