import { waitForCheckpoint } from '@impz/client/internal';
import { nameArg } from '../args/name-arg';
import { defineCommand, defineGroup } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { WAIT_SECONDS } from '../operations/constants';
import { runImpChange } from '../operations/run-imp-change';
import { waitWithProgress } from '../operations/wait-with-progress';
import { formatImp } from '../output/format-imp';
import { formatCheckpoints } from '../output/format-table';

const checkpointArg = {
  type: 'positional',
  description: 'checkpoint id or label',
  required: true,
} as const;

const listCommand = defineCommand({
  name: 'list',
  description: "List an imp's checkpoints, newest first",
  args: { name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const checkpoints = await client.checkpoints.list({ name: ctx.values.name });

      ctx.extensions.impz.print(checkpoints, formatCheckpoints);
    }),
});

const createCommand = defineCommand({
  name: 'create',
  description: "Checkpoint an imp's disk",
  args: {
    name: nameArg,
    label: { type: 'positional', description: 'label for the checkpoint', required: false },
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const impz = ctx.extensions.impz;

      const changed = await client.checkpoints.create({
        name: ctx.values.name,
        ...(ctx.values.label !== undefined && { label: ctx.values.label }),
        waitSeconds: WAIT_SECONDS,
      });

      const checkpoint = await waitForCheckpoint(client, changed, {
        waitFor: (id) => waitWithProgress(client, impz.io, { id, host: impz.host }),
      });

      impz.print(checkpoint, (one) => formatCheckpoints([one]));
    }),
});

const restoreCommand = defineCommand({
  name: 'restore',
  description: "Roll an imp's disk back to a checkpoint; an awake imp reboots",
  args: { name: nameArg, checkpoint: checkpointArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const impz = ctx.extensions.impz;
      const input = { name: ctx.values.name, checkpoint: ctx.values.checkpoint };

      const imp = await runImpChange(client, impz.io, {
        host: impz.host,
        send: (waits) => client.checkpoints.restore({ ...input, ...waits }),
      });

      impz.print(imp, formatImp);
    }),
});

const pinCommand = defineCommand({
  name: 'pin',
  description: 'Keep a checkpoint when impd removes old ones',
  args: { name: nameArg, checkpoint: checkpointArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await client.checkpoints.pin({
        name: ctx.values.name,
        checkpoint: ctx.values.checkpoint,
      });

      ctx.extensions.impz.print({}, null);
    }),
});

const unpinCommand = defineCommand({
  name: 'unpin',
  description: 'Let impd remove a pinned checkpoint again',
  args: { name: nameArg, checkpoint: checkpointArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await client.checkpoints.unpin({
        name: ctx.values.name,
        checkpoint: ctx.values.checkpoint,
      });

      ctx.extensions.impz.print({}, null);
    }),
});

const removeCommand = defineCommand({
  name: 'remove',
  description: 'Delete a checkpoint',
  args: { name: nameArg, checkpoint: checkpointArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await client.checkpoints.remove({
        name: ctx.values.name,
        checkpoint: ctx.values.checkpoint,
      });

      ctx.extensions.impz.print({}, null);
    }),
});

export const checkpointsCommand = defineGroup({
  name: 'checkpoints',
  description: "Copies of an imp's disk to roll it back to",
  subCommands: {
    list: listCommand,
    create: createCommand,
    restore: restoreCommand,
    pin: pinCommand,
    unpin: unpinCommand,
    remove: removeCommand,
  },
});
