import { nameArg } from '../args/name-arg';
import { defineCommand, defineGroup } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { formatNetworks } from '../output/format-table';

const networkArg = { type: 'positional', description: 'network name', required: true } as const;

const createCommand = defineCommand({
  name: 'create',
  description: 'Create a private network for imps',
  args: { network: networkArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const network = await client.networks.create({ name: ctx.values.network });

      ctx.extensions.impz.print(network, (one) => formatNetworks([one]));
    }),
});

const listCommand = defineCommand({
  name: 'list',
  description: 'List networks and the imps on each',
  args: {},
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const networks = await client.networks.list();

      ctx.extensions.impz.print(networks, formatNetworks);
    }),
});

const removeCommand = defineCommand({
  name: 'remove',
  description: "Delete a network; its imps' connections to each other end",
  args: { network: networkArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await client.networks.remove({ name: ctx.values.network });

      ctx.extensions.impz.print({}, null);
    }),
});

const joinCommand = defineCommand({
  name: 'join',
  description: "Put an imp on a network: it reaches the network's other imps, and they it",
  args: { network: networkArg, name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const network = await client.networks.join({
        network: ctx.values.network,
        name: ctx.values.name,
      });

      // on stderr, so stdout stays one document
      if (network.warning !== null) {
        ctx.extensions.impz.io.printError(`warning: ${network.warning}`);
      }

      ctx.extensions.impz.print(network, (one) => formatNetworks([one]));
    }),
});

const leaveCommand = defineCommand({
  name: 'leave',
  description: "Take an imp off a network; its connections to the network's imps end",
  args: { network: networkArg, name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const network = await client.networks.leave({
        network: ctx.values.network,
        name: ctx.values.name,
      });

      ctx.extensions.impz.print(network, (one) => formatNetworks([one]));
    }),
});

export const networksCommand = defineGroup({
  name: 'networks',
  description: 'Manage private networks between imps',
  subCommands: {
    create: createCommand,
    list: listCommand,
    remove: removeCommand,
    join: joinCommand,
    leave: leaveCommand,
  },
});
