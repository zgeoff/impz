import { requireFeatures } from '@impz/client';
import { integer } from 'gunshi/combinators';
import { detachKeyArg, nameArg, requireSessionName } from '../args/name-arg';
import { defineCommand, defineGroup } from '../cli/define-command';
import { runAction } from '../cli/run-action';
import { CommandExitError } from '../cli/usage-error';
import { createExecIO, runExec } from '../exec/create-exec-io';
import { DEFAULT_SESSION, parseDetachKey } from '../exec/parse-detach-key';
import { requireCommands } from '../exec/require-commands';
import { formatSessionLogs, formatSessions } from '../output/format-table';
import { readTermEnv } from '../sessions/read-term-env';
import { writeSessionLog } from '../sessions/write-session-log';

const sessionArg = { type: 'positional', description: 'session name', required: true } as const;

const generationArg = {
  type: 'positional',
  description: 'the generation, from impz sessions logs',
  required: false,
} as const;

const listCommand = defineCommand({
  name: 'list',
  description: "List an imp's sessions, without waking it",
  args: { name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const sessions = await client.sessions.list({ name: ctx.values.name });

      ctx.extensions.impz.print(sessions, formatSessions);
    }),
});

const attachCommand = defineCommand({
  name: 'attach',
  description: 'Attach to a session in an imp: its recent output, then live (ctrl-] detaches)',
  args: {
    name: nameArg,
    session: {
      type: 'positional',
      description: `session name (default ${DEFAULT_SESSION})`,
      required: false,
    },
    'detach-key': detachKeyArg,
  },
  run: async (ctx) => {
    const session = requireSessionName(ctx.values.session ?? DEFAULT_SESSION);
    const detachKey = parseDetachKey(ctx.values['detach-key']);

    requireCommands();

    const code = await runExec(
      {
        host: ctx.extensions.impz.host,
        name: ctx.values.name,
        argv: [],
        tty: true,
        env: readTermEnv(ctx.extensions.impz.io.env),
        session: { name: session, attachOnly: true, detachKey },
      },
      createExecIO(ctx.extensions.impz.io),
    );

    throw new CommandExitError(code, true);
  },
});

const killCommand = defineCommand({
  name: 'kill',
  description: 'End a session and what runs in it',
  args: { name: nameArg, session: sessionArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await client.sessions.kill({ name: ctx.values.name, session: ctx.values.session });

      ctx.extensions.impz.print({}, null);
    }),
});

const logsCommand = defineCommand({
  name: 'logs',
  description: "List the logs that an imp's sessions left, or those of one session",
  args: { name: nameArg, session: { ...sessionArg, required: false } },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const session = ctx.values.session;

      await requireFeatures(client, { sessionLog: 'list no logs' });

      const logs = await client.sessions.logs({
        name: ctx.values.name,
        ...(session !== undefined && { session }),
      });

      ctx.extensions.impz.print(logs, formatSessionLogs);
    }),
});

const readLogCommand = defineCommand({
  name: 'read-log',
  description: 'Write the raw output that a session logged to stdout',
  args: {
    name: nameArg,
    session: sessionArg,
    generation: { ...generationArg, description: 'the generation to read (default the newest)' },
    from: integer({ min: 0, description: 'the offset to read from (default 0)' }),
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, (client) =>
      writeSessionLog(client, ctx.extensions.impz.io, {
        name: ctx.values.name,
        session: ctx.values.session,
        generation: ctx.values.generation,
        from: ctx.values.from ?? 0,
      }),
    ),
});

const removeLogCommand = defineCommand({
  name: 'remove-log',
  description: "Delete the logs of an imp's sessions, of one session, or of one generation of it",
  args: { name: nameArg, session: { ...sessionArg, required: false }, generation: generationArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const name = ctx.values.name;
      const session = ctx.values.session;
      const executionGeneration = ctx.values.generation;

      await requireFeatures(client, { sessionLog: 'delete no log' });

      const result = await client.sessions.removeLog({
        name,
        ...(session !== undefined && { session }),
        ...(executionGeneration !== undefined && { executionGeneration }),
      });

      ctx.extensions.impz.print(
        result,
        (removed) => `removed ${String(removed.deleted)} session logs of ${name}`,
      );
    }),
});

export const sessionsCommand = defineGroup({
  name: 'sessions',
  description: "An imp's sessions and their logs",
  subCommands: {
    list: listCommand,
    attach: attachCommand,
    kill: killCommand,
    logs: logsCommand,
    'read-log': readLogCommand,
    'remove-log': removeLogCommand,
  },
});
