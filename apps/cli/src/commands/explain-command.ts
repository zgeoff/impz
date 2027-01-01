import { ORPCError } from '@impz/client';
import { toSettledResult } from '@zgeoff/std';
import { nameArg } from '../args/name-arg';
import { defineCommand } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import type { ImpClient } from '../config/create-imp-client';
import { buildExplainedMove } from '../output/build-explained-move';
import { buildExplanation } from '../output/build-explanation';
import { formatExplain } from '../output/format-explain';
import { readLastBoot } from './read-last-boot';
import { readOpenMove } from './read-open-move';

export const explainCommand = defineCommand({
  name: 'explain',
  description: "Show how an imp's last boot went: restored from memory, or cold and why",
  args: { name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const name = ctx.values.name;

      const result = await toSettledResult(client.imps.get({ name }));

      if (result.status === 'rejected') {
        const open = isNotFound(result.reason) ? await readOpenMove(client, name) : null;

        if (open === null) {
          throw result.reason;
        }

        const move = buildExplainedMove(open);

        ctx.extensions.impz.print({ move }, () => formatExplain({ move }));

        return;
      }

      const imp = result.value;

      const lastBoot = await readLastBoot(client, imp.id);
      const checkpoints = await client.checkpoints.listDetails({ name: imp.id });
      const ticket = await readNewestMove(client, imp.id);

      const explanation = buildExplanation(imp, lastBoot, checkpoints, ticket);

      ctx.extensions.impz.print(explanation, () => formatExplain(explanation));
    }),
});

function isNotFound(error: unknown): boolean {
  return error instanceof ORPCError && error.code === 'NOT_FOUND';
}

async function readNewestMove(client: ImpClient, id: string) {
  const status = await toSettledResult(client.moves.status({ id }));

  if (status.status === 'fulfilled') {
    return status.value;
  }

  // an imp that never moved has no ticket
  if (isNotFound(status.reason)) {
    return null;
  }

  throw status.reason;
}
