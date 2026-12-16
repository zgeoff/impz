import { readOpenOperations } from '@impz/durable';
import type { DurableQueries } from '@impz/durable';
import { FORK_KIND, ForkParamsSchema } from './fork-params';
import type { ForkParams } from './fork-params';

// The params of the memory forks that are open, an undoing one included: after recovery, each is a
// fork whose undo could not finish, and its imp is still being made.
export async function readOpenForks(db: DurableQueries): Promise<readonly ForkParams[]> {
  const open = await readOpenOperations(db, { kind: FORK_KIND });

  return open.flatMap((operation) => {
    const params = ForkParamsSchema.safeParse(operation.params);

    return params.success ? [params.data] : [];
  });
}
