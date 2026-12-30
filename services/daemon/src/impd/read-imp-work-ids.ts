import { readOpenOperations } from '@impz/durable';
import {
  MOVE_RECEIVE_KIND,
  MoveReceiveParamsSchema,
} from '../features/moves/move-receive-progress';
import type { ImpQueries } from '../platform/db/open-database';
import { readMoveTicket } from '../platform/db/read-move-ticket';
import { readStagedImp } from '../platform/db/read-staged-imp';
import { FORK_KIND, ForkParamsSchema } from '../vm/runtime/fork-params';

export async function readImpWorkIds(db: ImpQueries): Promise<ReadonlySet<string>> {
  const open = await readOpenOperations(db);

  const affected = await Promise.all(
    open.map(async (work) => {
      const targets = work.targetId === null ? [] : [work.targetId];

      if (work.kind === FORK_KIND) {
        const source = ForkParamsSchema.safeParse(work.params).data?.impId;

        if (source !== undefined) {
          targets.push(source);
        }
      }

      if (work.kind === MOVE_RECEIVE_KIND) {
        const ticket = MoveReceiveParamsSchema.safeParse(work.params).data?.ticketId;

        if (ticket !== undefined) {
          const receive = await readMoveTicket(db, ticket);

          const staged =
            typeof receive?.imp_id === 'string' ? undefined : await readStagedImp(db, ticket);

          const id = receive?.imp_id ?? staged?.id;

          if (id !== undefined) {
            targets.push(id);
          }
        }
      }

      return targets;
    }),
  );

  return new Set(affected.flat());
}
