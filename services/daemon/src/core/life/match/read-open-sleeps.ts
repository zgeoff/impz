import { readOpenOperations } from '@impz/durable';
import type { DurableQueries } from '@impz/durable';
import {
  FORCED_SLEEP_KIND,
  ForcedSleepParamsSchema,
  SLEEP_KIND,
  SleepParamsSchema,
} from '../../../vm/runtime/sleep-params';
import type { SleepParams } from '../../../vm/runtime/sleep-params';

export async function readOpenSleeps(db: DurableQueries): Promise<readonly SleepParams[]> {
  const open = [
    ...(await readOpenOperations(db, { kind: SLEEP_KIND })),
    ...(await readOpenOperations(db, { kind: FORCED_SLEEP_KIND })),
  ];

  return open.flatMap((operation) => {
    const schema =
      operation.kind === FORCED_SLEEP_KIND ? ForcedSleepParamsSchema : SleepParamsSchema;

    const params = schema.safeParse(operation.params);

    return params.success ? [params.data] : [];
  });
}
