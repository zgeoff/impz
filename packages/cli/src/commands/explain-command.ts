import { jsonArg, nameArg } from '../args/name-arg';
import { defineCommand } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { explainImp } from '../output/explain-imp';
import { formatExplain } from '../output/format-explain';
import { formatOutput } from '../output/format-output';

export const explainCommand = defineCommand({
  name: 'explain',
  description: "Show how an imp's last boot went: restored from memory, or cold and why",
  args: { name: nameArg, json: jsonArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const imp = await client.imps.get({ name: ctx.values.name });

      ctx.extensions.impz.io.print(
        formatOutput(explainImp(imp), ctx.values.json, () => formatExplain(imp)),
      );
    }),
});
