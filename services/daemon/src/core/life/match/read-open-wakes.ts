import { readOpenOperations } from '@impz/durable';
import type { DurableQueries } from '@impz/durable';
import {
  CLAIM_WAKE_KIND,
  TEMPLATE_RESTORE_KIND,
  WAKE_KIND,
  WakeParamsSchema,
} from '../../../vm/runtime/wake-params';
import type { WakeParams } from '../../../vm/runtime/wake-params';

// The params of the wakes that are open, a claim wake, a boot template's restore and an undoing
// one included: each holds the memory that it restores and the VM that it launched.
export async function readOpenWakes(db: DurableQueries): Promise<readonly WakeParams[]> {
  const open = [
    ...(await readOpenOperations(db, { kind: WAKE_KIND })),
    ...(await readOpenOperations(db, { kind: CLAIM_WAKE_KIND })),
    ...(await readOpenOperations(db, { kind: TEMPLATE_RESTORE_KIND })),
  ];

  return open.flatMap((operation) => {
    const params = WakeParamsSchema.safeParse(operation.params);

    return params.success ? [params.data] : [];
  });
}

export async function probeOpenWake(db: DurableQueries, impId: string): Promise<boolean> {
  const open = await readOpenWakes(db);

  return open.some((wake) => wake.impId === impId);
}
