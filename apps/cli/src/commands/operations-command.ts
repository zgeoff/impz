import { defineCommand, defineGroup } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { waitWithProgress } from '../operations/wait-with-progress';
import { formatOperation } from '../output/format-operation';
import { formatOperations } from '../output/format-operations';

const operationArg = {
  type: 'positional',
  description: 'operation ID, from impz operations list',
  required: true,
} as const;

const listCommand = defineCommand({
  name: 'list',
  description: 'List creates, checkpoint restores and parked work, with open operations first',
  args: {},
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const operations = await client.operations.list();

      ctx.extensions.impz.print(operations, formatOperations);
    }),
});

const getCommand = defineCommand({
  name: 'get',
  description: 'Show one operation, its steps and why it failed',
  args: { operation: operationArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const operation = await client.operations.get({ id: ctx.values.operation });

      ctx.extensions.impz.print(operation, formatOperation);
    }),
});

const waitCommand = defineCommand({
  name: 'wait',
  description: 'Wait for an operation to end; fails when the operation did',
  args: { operation: operationArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const operation = await waitWithProgress(client, ctx.extensions.impz.io, {
        id: ctx.values.operation,
        host: ctx.extensions.impz.host,
      });

      ctx.extensions.impz.print(operation, formatOperation);
    }),
});

const cancelCommand = defineCommand({
  name: 'cancel',
  description: 'Stop an operation once its running step ends, and undo what it did',
  args: { operation: operationArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const operation = await client.operations.cancel({ id: ctx.values.operation });

      ctx.extensions.impz.print(operation, formatOperation);
    }),
});

export const operationsCommand = defineGroup({
  name: 'operations',
  description: 'Follow the work that impd does after a command returns',
  subCommands: {
    list: listCommand,
    get: getCommand,
    wait: waitCommand,
    cancel: cancelCommand,
  },
});
