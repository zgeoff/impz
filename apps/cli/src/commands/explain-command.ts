import { nameArg } from '../args/name-arg';
import { defineCommand } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { buildExplanation } from '../output/build-explanation';
import { formatExplain } from '../output/format-explain';
import { readLastBoot } from './read-last-boot';

export const explainCommand = defineCommand({
  name: 'explain',
  description: "Show how an imp's last boot went: restored from memory, or cold and why",
  args: { name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const imp = await client.imps.get({ name: ctx.values.name });
      const lastBoot = await readLastBoot(client, imp.id);
      const checkpoints = await client.checkpoints.listDetails({ name: imp.id });

      // an aborted move clears the imp's mark, and its ticket still shows
      const moveStatus = await client.moves.status({ name: imp.id });

      const explanation = buildExplanation(imp, lastBoot, checkpoints, moveStatus);

      ctx.extensions.impz.print(explanation, () => formatExplain(explanation));
    }),
});
