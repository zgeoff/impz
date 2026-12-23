import { jsonArg } from '../args/name-arg';
import { defineCommand, defineGroup } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { waitWithProgress } from '../operations/wait-with-progress';
import { formatOperation } from '../output/format-operation';
import { formatOperations } from '../output/format-operations';
import { formatOutput } from '../output/format-output';

const operationArg = {
  type: 'positional',
  description: 'operation ID, from impz op list',
  required: true,
} as const;

const listCommand = defineCommand({
  name: 'list',
  description: 'List the creates that impd runs or ran in the last 30 days, newest first',
  args: { json: jsonArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const operations = await client.operations.list();

      ctx.extensions.impz.io.print(formatOutput(operations, ctx.values.json, formatOperations));
    }),
});

const showCommand = defineCommand({
  name: 'show',
  description: 'Show one operation, its steps and why it failed',
  args: { operation: operationArg, json: jsonArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const operation = await client.operations.get({ id: ctx.values.operation });

      ctx.extensions.impz.io.print(formatOutput(operation, ctx.values.json, formatOperation));
    }),
});

const waitCommand = defineCommand({
  name: 'wait',
  description: 'Wait for an operation to end; fails when the operation did',
  args: { operation: operationArg, json: jsonArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const io = ctx.extensions.impz.io;

      const operation = await waitWithProgress(client, io, {
        id: ctx.values.operation,
        host: ctx.extensions.impz.host,
      });

      io.print(formatOutput(operation, ctx.values.json, formatOperation));
    }),
});

const cancelCommand = defineCommand({
  name: 'cancel',
  description: 'Stop an operation once its running step ends, and undo what it did',
  args: { operation: operationArg, json: jsonArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const operation = await client.operations.cancel({ id: ctx.values.operation });

      ctx.extensions.impz.io.print(formatOutput(operation, ctx.values.json, formatOperation));
    }),
});

export const opCommand = defineGroup({
  name: 'op',
  description: 'Follow the work that impd does after a command returns',
  subCommands: {
    list: listCommand,
    show: showCommand,
    wait: waitCommand,
    cancel: cancelCommand,
  },
});
