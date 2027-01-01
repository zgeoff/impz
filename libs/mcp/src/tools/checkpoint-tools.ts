import { CheckpointLabelSchema, pickMadeCheckpoint } from '@impz/api';
import * as z from 'zod';
import { CALL_WAIT_SECONDS } from './constants';
import { defineTool } from './define-tool';
import type { Tool } from './define-tool';
import { PageInput, formatPage } from './format-page';
import { formatPending } from './format-pending';
import { ImpNameInput } from './imp-tools';
import { waitInTime } from './wait-in-time';

const CheckpointRefInput = z
  .string()
  .min(1)
  .describe('A checkpoint ID or label such as clean, from imp_list_checkpoints');

export const CHECKPOINT_TOOLS: readonly Tool[] = [
  defineTool({
    name: 'imp_checkpoint',
    scope: 'manage',
    description:
      'Saves an imp’s disk and returns a checkpoint reference. Use it before a risky change. Restore files with imp_restore or try a copy with imp_fork. Running processes are not saved. A save that takes over 50 seconds returns pending and an operation ID for operation_wait.',
    input: z.strictObject({
      imp: ImpNameInput,
      label: CheckpointLabelSchema.optional().describe(
        'A label to find the checkpoint by, such as before-migration. Omit to receive an ID',
      ),
    }),
    annotations: {
      title: 'Checkpoint an imp',
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    run: async (input, context) => {
      context.guard.require(input.imp);

      const answer = context.client.checkpoints.create({
        name: input.imp,
        ...(input.label !== undefined && { label: input.label }),
        waitSeconds: CALL_WAIT_SECONDS,
      });

      const saved = await waitInTime(context, answer, async (impID, signal, ended) => {
        const checkpoints = await context.client.checkpoints.list({ name: impID }, { signal });

        const made = pickMadeCheckpoint(checkpoints, ended);

        if (made === undefined) {
          throw new Error('the checkpoint was made, but is gone again');
        }

        return made;
      });

      if (saved.kind === 'pending') {
        return {
          text: formatPending({
            operationID: saved.operationID,
            doing: `saving the disk of ${input.imp}`,
            check: 'Call imp_list_checkpoints to see when the checkpoint is there.',
          }),
        };
      }

      return { text: `Saved ${saved.result.label ?? saved.result.id} on ${input.imp}.` };
    },
  }),
  defineTool({
    name: 'imp_list_checkpoints',
    scope: 'read',
    description:
      'Lists up to 20 saved disks with their references, dates and sizes when known. Use it to choose a checkpoint for imp_restore or imp_fork. To save a new one use imp_checkpoint.',
    input: z.strictObject({ imp: ImpNameInput, ...PageInput }),
    annotations: { title: 'List checkpoints', readOnlyHint: true, openWorldHint: false },
    run: async (input, context) => {
      context.guard.require(input.imp);

      const checkpoints = await context.client.checkpoints.list({ name: input.imp });

      return {
        text: formatPage(checkpoints, input.cursor, (item) =>
          [
            item.label ?? item.id,
            item.createdAt.toISOString(),
            item.sizeBytes === undefined ? '' : `${item.sizeBytes} bytes`,
          ]
            .join('  ')
            .trim(),
        ),
      };
    },
  }),
  defineTool({
    name: 'imp_restore',
    scope: 'manage',
    cancellable: false,
    description:
      'Restores a saved disk and returns the imp’s state. Use it to discard later writes and memory. To keep the current computer use imp_fork instead. An awake imp boots fresh. Cancellation does not stop a restore. A restore that takes over 50 seconds returns pending and an operation ID for operation_wait.',
    input: z.strictObject({ imp: ImpNameInput, checkpoint: CheckpointRefInput }),
    annotations: {
      title: 'Restore a checkpoint',
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    run: async (input, context) => {
      context.guard.require(input.imp);

      const answer = context.client.checkpoints.restore({
        name: input.imp,
        checkpoint: input.checkpoint,
        waitSeconds: CALL_WAIT_SECONDS,
      });

      const restored = await waitInTime(context, answer, (impID, signal) =>
        context.client.imps.get({ name: impID }, { signal }),
      );

      if (restored.kind === 'pending') {
        return {
          text: formatPending({
            operationID: restored.operationID,
            doing: `restoring ${input.imp}`,
            check: 'Call imp_inspect to see its state.',
          }),
        };
      }

      const imp = restored.result;
      const text = `Restored ${input.imp} from ${input.checkpoint} (${imp.state}).`;

      return { text: imp.error === undefined ? text : `${text}\n${imp.error}` };
    },
  }),
  defineTool({
    name: 'imp_delete_checkpoint',
    scope: 'manage',
    description:
      'Permanently deletes one saved disk and confirms the reference. Use it when you no longer need that checkpoint. The current computer and its files stay intact.',
    input: z.strictObject({ imp: ImpNameInput, checkpoint: CheckpointRefInput }),
    annotations: {
      title: 'Delete a checkpoint',
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    run: async (input, context) => {
      context.guard.require(input.imp);

      await context.client.checkpoints.remove({ name: input.imp, checkpoint: input.checkpoint });

      return { text: `Deleted ${input.checkpoint} on ${input.imp}.` };
    },
  }),
];
