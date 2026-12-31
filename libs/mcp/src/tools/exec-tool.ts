import { EXEC_REQUIREMENTS, ImpIDSchema } from '@impz/api';
import * as z from 'zod';
import { readCommandOutput, waitForCommand } from '../exec/create-command-store';
import { runCapped } from '../exec/run-capped';
import { defineTool } from './define-tool';
import type { Tool, ToolContext } from './define-tool';
import { ImpNameInput } from './imp-tools';

const DEFAULT_TIMEOUT_S = 120;
const MAX_TIMEOUT_S = 1800;
const DEFAULT_OUTPUT_BYTES = 4 * 1024;
const MAX_OUTPUT_BYTES = 256 * 1024;

const OutputLimit = z
  .int()
  .min(1024)
  .max(MAX_OUTPUT_BYTES)
  .default(DEFAULT_OUTPUT_BYTES)
  .describe('Combined stdout and stderr bytes, such as 8192. Omit for 4096.');

const Wait = z
  .int()
  .min(0)
  .max(MAX_TIMEOUT_S)
  .default(10)
  .describe(
    'Seconds to wait before returning a running command reference, such as 5. Omit for 10. Zero returns immediately.',
  );

const CommandID = z
  .string()
  .describe('The command reference from imp_exec, such as 971cca95-1d01-4040-9473-21c5942bbbed.');

const ExecInput = z
  .strictObject({
    imp: ImpNameInput,
    command: z
      .string()
      .min(1)
      .optional()
      .describe('A shell command line, run as /bin/sh -c COMMAND, such as pwd. Give this or argv.'),
    argv: z
      .array(z.string())
      .min(1)
      .optional()
      .describe(
        'The program and its arguments, run as they are with no shell, such as ["ls","-a"]. Give this or command.',
      ),
    stdin: z
      .string()
      .optional()
      .describe(
        "Text for the command's stdin, such as hello, which then closes; closed at once when omitted",
      ),
    cwd: z
      .string()
      .optional()
      .describe("The working directory, such as /app; the image's workdir or HOME when omitted"),
    env: z
      .record(z.string(), z.string())
      .optional()
      .describe("Environment variables such as {DEBUG: '1'}. Omit to use the image defaults."),
    require: z
      .array(z.enum(EXEC_REQUIREMENTS))
      .optional()
      .describe(
        "What impd must ensure before the command starts, or the call fails with PRECONDITION_FAILED and nothing runs. broker: impd set the credential broker's proxy variables and CA bundle for this boot. Omit for no requirements.",
      ),
    timeoutSeconds: z
      .int()
      .min(1)
      .max(MAX_TIMEOUT_S)
      .default(DEFAULT_TIMEOUT_S)
      .describe(
        `How long the command may run, waking the imp included, such as 60 (default ${String(DEFAULT_TIMEOUT_S)})`,
      ),
    maxOutputBytes: OutputLimit,
    waitSeconds: Wait,
  })
  .refine((input) => (input.command === undefined) !== (input.argv === undefined), {
    error: 'give either command or argv',
  });

export const EXEC_TOOL: Tool = defineTool({
  name: 'imp_exec',
  scope: 'exec',
  description:
    'Runs a command and returns combined output, with status on failure. Use it to build, test or search. To read or change a known file use imp_read or imp_edit. You get the beginning and end of long output and a reference for imp_output. Running commands continue after the wait until stopped or timed out.',
  input: ExecInput,
  annotations: {
    title: 'Run a command',
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  },
  run: async (input, context) => {
    context.guard.require(input.imp);
    context.waitSignal.throwIfAborted();

    const command = context.commands.start({
      owner: context.owner,
      imp: input.imp,
      ends: context.ends,
      run: (signal, onOutput, onTarget) =>
        runCapped(context.client.openExec, input.imp, {
          onTarget,
          argv: input.argv ?? ['/bin/sh', '-c', input.command ?? ''],
          ...(input.stdin !== undefined && { stdin: new TextEncoder().encode(input.stdin) }),
          ...(input.cwd !== undefined && { cwd: input.cwd }),
          ...(input.env !== undefined && { env: input.env }),
          ...(input.require !== undefined && { require: input.require }),
          timeoutMs: input.timeoutSeconds * 1000,
          maxOutputBytes: 0,
          headBytes: 0,
          signal,
          onOutput,
          killGraceMs: context.killGraceMs,
          after: context.after,
        }),
    });

    const stop = () => {
      command.abort.abort();
    };

    context.signal.addEventListener('abort', stop, { once: true });

    try {
      await waitForCommand(command, input.waitSeconds * 1000, context.after, context.waitSignal);

      if (context.signal.aborted) {
        await command.done;
      }

      context.signal.throwIfAborted();

      if (
        command.impID !== undefined ||
        (command.status !== undefined && !command.failure) ||
        command.output.finish().head.length > 0
      ) {
        await requireCommandAccess(context.client, command.impID);

        context.signal.throwIfAborted();
      }

      const text = readCommandOutput(command, input.maxOutputBytes);

      if (command.status !== undefined && command.cursor <= input.maxOutputBytes) {
        command.forget();
      }

      return { text };
    } catch (error) {
      if (command.status === undefined) {
        command.abort.abort();

        await command.done;
      }

      if (context.signal.aborted || command.cursor <= input.maxOutputBytes) {
        command.forget();
      }

      throw error;
    } finally {
      context.signal.removeEventListener('abort', stop);
    }
  },
});

export const OUTPUT_TOOL: Tool = defineTool({
  name: 'imp_output',
  scope: 'exec',
  description:
    'Reads new output and status from a command without running it again. Use it after imp_exec returns a command reference. Give a byte offset to revisit older output. You can recover the first and last 512 KiB for up to ten minutes after exit, subject to capacity.',
  input: z.strictObject({
    command: CommandID,
    offset: z
      .int()
      .nonnegative()
      .optional()
      .describe(
        'Byte position such as 2048 from the continuation message. Omit to read only new output.',
      ),
    maxOutputBytes: OutputLimit,
    waitSeconds: Wait,
  }),
  annotations: { title: 'Read command output', readOnlyHint: true, openWorldHint: false },
  run: async (input, context) => {
    if (!context.canExec) {
      throw new Error('FORBIDDEN: command output and control require exec access.');
    }

    const command = context.commands.get(context.owner, input.command);

    context.guard.require(command.imp);

    if (input.offset === undefined) {
      await waitForCommand(command, input.waitSeconds * 1000, context.after, context.waitSignal);
    }

    context.signal.throwIfAborted();

    await requireCommandAccess(context.client, command.impID);

    return { text: readCommandOutput(command, input.maxOutputBytes, input.offset) };
  },
});

export const STOP_TOOL: Tool = defineTool({
  name: 'imp_stop',
  scope: 'exec',
  description:
    'Stops a command group and returns the final output and status. Use it when you no longer need a running command. To check progress use imp_output. Processes that started a separate session may continue.',
  input: z.strictObject({ command: CommandID }),
  annotations: {
    title: 'Stop a command',
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
  run: async (input, context) => {
    if (!context.canExec) {
      throw new Error('FORBIDDEN: command output and control require exec access.');
    }

    const command = context.commands.get(context.owner, input.command);

    context.guard.require(command.imp);

    await requireCommandAccess(context.client, command.impID);

    command.abort.abort();

    await command.done;
    await requireCommandAccess(context.client, command.impID);

    return { text: readCommandOutput(command, DEFAULT_OUTPUT_BYTES) };
  },
});

async function requireCommandAccess(client: ToolContext['client'], impID: string | undefined) {
  if (impID === undefined || !ImpIDSchema.safeParse(impID).success) {
    throw new Error(
      'Cannot confirm the original imp ID. Check the imp before running the command again. Older hosts need an impd update.',
    );
  }

  const imp = await client.imps.get({ name: impID });

  if (imp.id !== impID || imp.canExec !== true) {
    throw new Error(
      'FORBIDDEN: command output and control require exec access to the original imp.',
    );
  }
}
