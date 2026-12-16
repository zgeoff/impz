import { readOpenOperations } from '@impz/durable';
import type { DurableQueries } from '@impz/durable';
import { SLEEP_KIND, SleepParamsSchema } from './sleep-params';
import type { SleepParams } from './sleep-params';

// The params of the sleeps that are open, an undoing one included: after recovery, each is a sleep
// whose undo could neither resume nor stop its VM.
export async function readOpenSleeps(db: DurableQueries): Promise<readonly SleepParams[]> {
  const open = await readOpenOperations(db, { kind: SLEEP_KIND });

  return open.flatMap((operation) => {
    const params = SleepParamsSchema.safeParse(operation.params);

    return params.success ? [params.data] : [];
  });
}
