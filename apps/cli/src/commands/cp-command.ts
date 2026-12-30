import { toProgressOutput } from '../cli/command-io';
import { defineCommand } from '../cli/define-command';
import { runCp } from '../cp/run-cp';
import { requireCommands } from '../exec/require-commands';

const SIDE_DESCRIPTION =
  'a local path, or IMP:PATH in an imp, where IMP is a name, project/name or ID; write a local path that looks like one with ./ in front, as ./forge/pr-52:notes';

export const cpCommand = defineCommand({
  name: 'cp',
  description:
    'Copy a file or directory into or out of an imp (impz cp ./dir box:/srv/dir, impz cp box:/var/log/x .)',
  args: {
    source: { type: 'positional', description: SIDE_DESCRIPTION, required: true },
    target: { type: 'positional', description: SIDE_DESCRIPTION, required: true },
    owner: {
      type: 'string',
      description:
        'owner of what a copy into an imp makes: user, uid, user:group (default: the owner of the directory it lands in)',
    },
  },
  run: (ctx) => {
    requireCommands();

    return runCp({
      host: ctx.extensions.impz.host,
      env: ctx.extensions.impz.io.env,
      warn: ctx.extensions.impz.io.printError,
      output: toProgressOutput(ctx.extensions.impz.io),
      writeErr: ctx.extensions.impz.io.writeErr,
      now: ctx.extensions.impz.io.clock.now,
      source: ctx.values.source,
      target: ctx.values.target,
      ...(ctx.values.owner !== undefined && { owner: ctx.values.owner }),
    });
  },
});
