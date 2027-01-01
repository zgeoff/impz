import { ServiceRestartSchema } from '@impz/api';
import type { ServiceDef, ServiceList, ServiceLog } from '@impz/api';
import { ORPCError } from '@impz/client';
import { choice, integer } from 'gunshi/combinators';
import { match } from 'ts-pattern';
import { nameArg } from '../args/name-arg';
import { defineCommand, defineGroup } from '../cli/define-command';
import { RefusedError } from '../cli/refused-error';
import { formatError, runAction } from '../cli/run-action';
import { UsageError } from '../cli/usage-error';
import { runImpChange } from '../operations/run-imp-change';
import { formatJson } from '../output/format-json';
import { formatServices } from '../output/format-table';

const serviceArg = { type: 'positional', description: 'service name', required: true } as const;

interface ServiceAddArgs {
  readonly cmd?: string | undefined;
  readonly argv: readonly string[];
  readonly env?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly user?: string | undefined;
  readonly restart?: ServiceDef['restart'] | undefined;
}

/* @internal */
export function buildServiceDef(service: string, args: Readonly<ServiceAddArgs>): ServiceDef {
  if ((args.cmd === undefined) === (args.argv.length === 0)) {
    throw new UsageError('give the command once: --cmd "…" or after --');
  }

  const argv = args.cmd === undefined ? [...args.argv] : ['/bin/sh', '-c', args.cmd];
  const env = requireEnvEntries(args.env ?? []);
  const restart = args.restart;

  return {
    name: service,
    argv,
    ...(env.length > 0 && { env }),
    ...(args.cwd !== undefined && { cwd: args.cwd }),
    ...(args.user !== undefined && { user: args.user }),
    ...(restart !== undefined && { restart }),
  };
}

function requireEnvEntries(entries: readonly string[]): readonly string[] {
  for (const entry of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*=/u.test(entry)) {
      throw new UsageError(`--env ${entry}: want KEY=VALUE`);
    }
  }

  return entries;
}

const addCommand = defineCommand({
  name: 'add',
  description:
    'Add a service to an imp and start it (impz services add <name> <service> --cmd "…" or -- argv)',
  args: {
    name: nameArg,
    service: serviceArg,
    cmd: { type: 'string', description: 'the command, run by /bin/sh' },
    env: { type: 'string', multiple: true, description: 'KEY=VALUE; give it once per variable' },
    cwd: { type: 'string', description: 'working directory (default /)' },
    user: { type: 'string', description: "user to run as (default the image's)" },
    restart: choice(ServiceRestartSchema.options, {
      description: 'always (default), on-failure or never',
    }),
    replace: { type: 'boolean', description: 'replace a service by that name' },
    port: integer({
      min: 1,
      max: 65_535,
      description:
        'the port it listens on, which gives it a URL of its own, <service>--<name> (needs manage; impz url prints it)',
    }),
    'http-port': integer({
      min: 1,
      max: 65_535,
      description: "then point the imp's URL at this port (impz update; needs manage)",
    }),
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const name = ctx.values.name;
      const httpPort = ctx.values['http-port'];
      const port = ctx.values.port;

      const def = buildServiceDef(ctx.values.service, {
        cmd: ctx.values.cmd,
        argv: ctx.rest,
        env: ctx.values.env,
        cwd: ctx.values.cwd,
        user: ctx.values.user,
        restart: ctx.values.restart,
      });

      await client.services.add({
        name,
        service: def,
        ...(port !== undefined && { port }),
        ...(ctx.values.replace === true && { replace: true }),
      });

      if (httpPort === undefined) {
        ctx.extensions.impz.print({}, null);

        return;
      }

      try {
        await runImpChange(client, ctx.extensions.impz.io, {
          host: ctx.extensions.impz.host,
          send: (waits) => client.imps.update({ name, httpPort, ...waits }),
        });
      } catch (error) {
        throw new RefusedError(
          'HTTP_PORT_NOT_SET',
          formatPortRefusal(name, def.name, httpPort, error),
          { cause: error },
        );
      }

      ctx.extensions.impz.print({}, null);
    }),
});

function formatPortRefusal(name: string, service: string, port: number, error: unknown): string {
  const forbidden = error instanceof ORPCError && error.code === 'FORBIDDEN';
  const retry = `impz update ${name} --http-port ${String(port)}`;
  const reason = forbidden ? 'setting the HTTP port needs a token with manage' : formatError(error);

  return `service ${service} was added and runs, but the HTTP port was not set: ${reason}. Run \`${retry}\` to set it.`;
}

const listCommand = defineCommand({
  name: 'list',
  description: "List an imp's services; a sleeping imp's as its last sleep left them",
  args: { name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const impz = ctx.extensions.impz;
      const name = ctx.values.name;

      // only a table needs the imp: it can't show that its states are as old as the sleep
      const [listed, imp] = await Promise.all([
        client.services.list({ name }),
        impz.isHuman ? client.imps.get({ name }) : null,
      ]);

      if (impz.isHuman) {
        const waitForSettlement = 'Wait for settlement and list services again.';

        for (const service of listed.services) {
          if (service.isUnsettled === true) {
            impz.io.printError(
              `impz: ${name}: service ${service.name} has an unsettled address. ${waitForSettlement}`,
            );
          }
        }

        for (const address of listed.addressesWithoutService ?? []) {
          if (address.isUnsettled === true) {
            impz.io.printError(
              `impz: ${name}: service address ${address.name} on port ${address.port} is unsettled. ${waitForSettlement}`,
            );
          } else {
            impz.io.printError(
              `impz: ${name}: service address ${address.name} points to port ${address.port} without a service`,
            );
          }
        }
      }

      if (listed.recorded && imp?.state === 'sleeping') {
        impz.io.printError(
          `impz: ${name} is sleeping: its services as they were when it went to sleep`,
        );
      }

      impz.print(listed, formatServiceList);
    }),
});

function formatServiceList(listed: ServiceList): string {
  return listed.recorded
    ? formatServices(listed.services)
    : 'the imp is asleep, and its last sleep recorded no services list';
}

const removeCommand = defineCommand({
  name: 'remove',
  description: 'Stop a service and delete its file; its logs stay',
  args: { name: nameArg, service: serviceArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await client.services.remove({ name: ctx.values.name, service: ctx.values.service });

      ctx.extensions.impz.print({}, null);
    }),
});

const restartCommand = defineCommand({
  name: 'restart',
  description: 'Stop a service and start it again from its file, so an edit applies',
  args: { name: nameArg, service: serviceArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await client.services.restart({ name: ctx.values.name, service: ctx.values.service });

      ctx.extensions.impz.print({}, null);
    }),
});

// a line with no end yet goes out in pieces of this many characters, each
// with the prefix, so one huge line never piles up in memory
const MAX_PARTIAL_LINE = 65_536;

type LogText = Extract<ServiceLog, { readonly type: 'log' }>;

/* @internal */
export function createLogPrinter(prefix: boolean, write: (text: string) => void) {
  const partial = new Map<string, string>();

  return {
    print: (log: Readonly<LogText>) => {
      if (!prefix) {
        write(log.text);

        return;
      }

      const lines = `${partial.get(log.service) ?? ''}${log.text}`.split('\n');
      let rest = lines.pop() ?? '';

      while (rest.length > MAX_PARTIAL_LINE) {
        lines.push(rest.slice(0, MAX_PARTIAL_LINE));

        rest = rest.slice(MAX_PARTIAL_LINE);
      }

      partial.set(log.service, rest);

      for (const line of lines) {
        write(`${log.service} | ${line}\n`);
      }
    },
    flush: () => {
      for (const [service, rest] of partial) {
        if (rest !== '') {
          write(`${service} | ${rest}\n`);
        }
      }

      partial.clear();
    },
  };
}

const logsCommand = defineCommand({
  name: 'logs',
  description: "Print an imp's service logs (impz services logs <name> [service] [-f] [-n lines])",
  args: {
    name: nameArg,
    service: {
      type: 'positional',
      description: 'service name (default every service)',
      required: false,
    },
    follow: { type: 'boolean', short: 'f', description: 'keep printing what they write' },
    lines: integer({
      min: 0,
      max: 100_000,
      short: 'n',
      description: 'lines to print first (default 100)',
    }),
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const io = ctx.extensions.impz.io;
      const lines = ctx.values.lines;
      const service = ctx.values.service;
      const printer = createLogPrinter(service === undefined, io.writeOut);

      const stream = await client.services.logs({
        name: ctx.values.name,
        ...(service !== undefined && { service }),
        ...(lines !== undefined && { lines }),
        ...(ctx.values.follow === true && { follow: true }),
      });

      for await (const event of stream) {
        if (!ctx.extensions.impz.isHuman) {
          io.print(formatJson(event));
        } else if (event.type === 'log') {
          printer.print(event);
        } else {
          io.printError(`impz: ${formatLogEvent(ctx.values.name, event)}`);
        }
      }

      printer.flush();
    }),
});

export const servicesCommand = defineGroup({
  name: 'services',
  description: "An imp's services: programs that start with it and stay up",
  subCommands: {
    list: listCommand,
    add: addCommand,
    restart: restartCommand,
    logs: logsCommand,
    remove: removeCommand,
  },
});

/* @internal */
export function formatLogEvent(
  name: string,
  event: Readonly<Exclude<ServiceLog, { readonly type: 'log' }>>,
): string {
  return match(event)
    .with(
      { type: 'sleeping' },
      (sleeping) =>
        `${name} is ${sleeping.state}; waiting for it to run (a follow does not wake it)`,
    )
    .with({ type: 'awake' }, () => `${name} runs again`)
    .with({ type: 'restarting' }, () => 'impd is restarting; the follow ends')
    .exhaustive();
}
