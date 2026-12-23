import { nameArg } from '../args/name-arg';
import { defineCommand } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { formatImpInfo } from '../output/format-imp-info';

export const getCommand = defineCommand({
  name: 'get',
  description: 'Show one imp with its container',
  args: { name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const imp = await client.imps.get({ name: ctx.values.name });

      ctx.extensions.impz.print(imp, formatImpInfo);
    }),
});
