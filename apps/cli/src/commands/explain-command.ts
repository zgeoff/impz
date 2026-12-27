import { ORPCError } from '@impz/client';
import { isRecord, toSettledResult } from '@zgeoff/std';
import { nameArg } from '../args/name-arg';
import { defineCommand } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import type { ImpClient } from '../config/create-imp-client';
import { buildExplanation } from '../output/build-explanation';
import { formatExplain } from '../output/format-explain';
import { readLastBoot } from './read-last-boot';

export const explainCommand = defineCommand({
  name: 'explain',
  description: "Show how an imp's last boot went: restored from memory, or cold and why",
  args: { name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const name = ctx.values.name;

      const result = await toSettledResult(client.imps.get({ name }));

      if (result.status === 'rejected') {
        const move = await readReceivingMove(client, name, result.reason);

        if (move === null) {
          throw result.reason;
        }

        ctx.extensions.impz.print({ move }, () => formatExplain({ move }));

        return;
      }

      const imp = result.value;

      const lastBoot = await readLastBoot(client, imp.id);
      const checkpoints = await client.checkpoints.listDetails({ name: imp.id });

      // an aborted move clears the imp's mark, and its ticket still shows
      const moveStatus = await client.moves.status({ name: imp.id });

      const explanation = buildExplanation(imp, lastBoot, checkpoints, moveStatus);

      ctx.extensions.impz.print(explanation, () => formatExplain(explanation));
    }),
});

async function readReceivingMove(client: ImpClient, name: string, error: unknown) {
  if (!(error instanceof ORPCError) || error.code !== 'NOT_FOUND') {
    return null;
  }

  const data: unknown = error.data;

  if (!isRecord(data) || data['kind'] !== 'imp' || data['name'] !== name) {
    return null;
  }

  const result = await toSettledResult(client.moves.status({ name }));

  if (result.status === 'rejected' || result.value.state !== 'receiving' || !result.value.receive) {
    return null;
  }

  const received = result.value.receive;

  return { kind: 'receiving' as const, ticketId: received.ticketId, peer: received.peer };
}
