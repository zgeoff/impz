import { readOpenOperations } from '@impz/durable';
import type { ImpDatabase } from '../../platform/db/open-database';
import { FORK_KIND, ForkParamsSchema } from '../../vm/runtime/fork-params';

export async function readImpWorkIds(db: ImpDatabase): Promise<ReadonlySet<string>> {
  const open = await readOpenOperations(db);

  return new Set(
    open.flatMap((work) => {
      const targets = work.targetId === null ? [] : [work.targetId];

      if (work.kind === FORK_KIND) {
        const source = ForkParamsSchema.safeParse(work.params).data?.impId;

        if (source !== undefined) {
          targets.push(source);
        }
      }

      return targets;
    }),
  );
}
