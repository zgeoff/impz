import { EGRESS_MODE_TRAITS } from '@impz/api';
import type { ForkResult } from '@impz/api';
import { CONSOLE_SHELL, EXEC_REQUIREMENTS, requireFeatures } from '@impz/client';
import type { ExecRequirement } from '@impz/client';
import invariant from 'tiny-invariant';
import { detachKeyArg, nameArg, operandsArg, requireSessionName } from '../args/name-arg';
import { labelArg, projectArg, readPlacementArgs } from '../args/read-placement-args';
import { requirePlacementFeature } from '../args/require-placement-feature';
import type { ImpzExtension } from '../cli/build-impz-plugin';
import { defineCommand } from '../cli/define-command';
import { listOperands } from '../cli/list-operands';
import { runAction } from '../cli/run-action';
import { UnavailableError } from '../cli/unavailable-error';
import { CommandExitError, UsageError } from '../cli/usage-error';
import type { ImpClient } from '../config/create-imp-client';
import { createExecIO, runExec } from '../exec/create-exec-io';
import { DEFAULT_SESSION, parseDetachKey } from '../exec/parse-detach-key';
import { listSavedTargets, runOnHosts } from '../hosts/run-on-hosts';
import { formatHostImps } from '../output/format-host-imps';
import { formatImp } from '../output/format-imp';
import { formatImpInfo } from '../output/format-imp-info';
import { formatImps } from '../output/format-imps';
import { printTrustWarnings } from '../output/print-trust-warnings';
import { parseDuration } from '../parse/parse-duration';
import { formatPolicy, parsePolicy } from '../parse/parse-policy';
import { readTermEnv } from '../sessions/read-term-env';

export const listCommand = defineCommand({
  name: 'list',
  description: 'List imps',
  args: {
    all: {
      type: 'boolean',
      description: 'list the imps on every saved host (see impz hosts list)',
    },
    builders: {
      type: 'boolean',
      description: 'list the image builders impd runs for builds too',
    },
  },
  run: async (ctx) => {
    if (ctx.values.all !== true) {
      await runAction(ctx.extensions.impz, async (client) => {
        const input = ctx.values.builders === true ? { builders: true } : undefined;

        const imps = await client.imps.list(input);

        ctx.extensions.impz.print(imps, formatImps);
      });

      return;
    }

    if (ctx.extensions.impz.host !== null) {
      throw new UsageError('--all lists every saved host; drop --host');
    }

    await listAllImps(ctx.extensions.impz, ctx.values.builders === true);
  },
});

/* @internal */
export async function listAllImps(
  impz: Pick<ImpzExtension, 'io' | 'print'>,
  hasBuilders: boolean,
): Promise<void> {
  const input = hasBuilders ? { builders: true } : undefined;
  const io = impz.io;

  const answers = await runOnHosts(
    listSavedTargets(io.env, io.printError),
    (client, signal) => client.imps.list(input, { signal }),
    io.clock.schedule,
  );

  const imps = answers.flatMap((answer) =>
    'value' in answer ? answer.value.map((imp) => ({ ...imp, host: answer.host })) : [],
  );

  const errors = answers.flatMap((answer) =>
    'error' in answer ? [{ host: answer.host, message: answer.error }] : [],
  );

  impz.print({ imps, errors }, (listed) => formatHostImps(listed.imps));

  if (errors.length > 0) {
    const reasons = errors.map((error) => `${error.host}: ${error.message}`);

    throw new UnavailableError(reasons.join('; '));
  }
}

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

export const startCommand = defineCommand({
  name: 'start',
  description: 'Boot a stopped imp',
  args: { name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const imp = await client.imps.start({ name: ctx.values.name });

      ctx.extensions.impz.print(imp, formatImp);
    }),
});

export const stopCommand = defineCommand({
  name: 'stop',
  description: 'Shut an imp down (its disk stays, its memory and leases do not)',
  args: { name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      // a person typed it, so the imp's leases end rather than refuse it
      const imp = await client.imps.stop({ name: ctx.values.name, force: true });

      ctx.extensions.impz.print(imp, formatImp);
    }),
});

export const removeCommand = defineCommand({
  name: 'remove',
  description: 'Destroy an imp and its disk and checkpoints',
  args: { name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      await client.imps.destroy({ name: ctx.values.name });

      ctx.extensions.impz.print({}, null);
    }),
});

export const sleepCommand = defineCommand({
  name: 'sleep',
  description: 'Snapshot an imp to disk and free its RAM, ending its leases',
  args: { name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      // a person typed it, so the imp's leases end rather than refuse it
      const imp = await client.imps.sleep({ name: ctx.values.name, force: true });

      ctx.extensions.impz.print(imp, formatImp);
    }),
});

export const wakeCommand = defineCommand({
  name: 'wake',
  description: 'Resume a sleeping or stopped imp',
  args: { name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const imp = await client.imps.wake({ name: ctx.values.name });

      ctx.extensions.impz.print(imp, formatImp);
    }),
});

export const holdCommand = defineCommand({
  name: 'hold',
  description: 'Keep an imp awake for a while (0 releases)',
  args: {
    name: nameArg,
    duration: { type: 'positional', description: 'e.g. 90s, 15m, 2h', required: true },
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const imp = await client.imps.hold({
        name: ctx.values.name,
        seconds: parseDuration(ctx.values.duration),
      });

      ctx.extensions.impz.print(
        imp,
        () => `${imp.name} held until ${imp.holdUntil?.toISOString() ?? 'released'}`,
      );
    }),
});

export const urlCommand = defineCommand({
  name: 'url',
  description:
    "Print an imp's URLs: https first when HTTPS is on, then its tailnet name, local and tailnet, then one per service that has a port",
  args: { name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const urls = await client.imps.url({ name: ctx.values.name });

      ctx.extensions.impz.print(urls, formatUrls);
    }),
});

type ImpUrls = Awaited<ReturnType<ImpClient['imps']['url']>>;

function formatUrls(urls: ImpUrls): string {
  const shown = [
    urls.https,
    urls.public === urls.https ? null : urls.public,
    urls.service,
    urls.local,
    urls.tailnet,
    ...(urls.services ?? []).map((service) => service.https ?? service.local),
  ];

  return shown.filter((url) => url !== null).join('\n');
}

export const policyCommand = defineCommand({
  name: 'policy',
  description: 'Show what an imp may reach: its egress policy',
  args: { name: nameArg },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const policy = await client.imps.policy({ name: ctx.values.name });

      ctx.extensions.impz.print(policy, formatPolicy);
    }),
});

export const setPolicyCommand = defineCommand({
  name: 'set-policy',
  description: "Set an imp's egress policy: open, public, box with --allow, or none",
  args: {
    name: nameArg,
    mode: { type: 'positional', description: 'open, public, box or none', required: true },
    allow: {
      type: 'string',
      description: 'what a box may reach: hosts, *.domains, IP addresses or CIDRs, comma-separated',
    },
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      const policy = parsePolicy(ctx.values.mode, ctx.values.allow);

      invariant(policy !== undefined, 'a mode gives a policy');

      if (EGRESS_MODE_TRAITS[policy.mode].isPublic) {
        await requireFeatures(client, { publicEgress: 'refuse the public egress policy' });
      }

      const current = await client.imps.setPolicy({ name: ctx.values.name, policy });

      ctx.extensions.impz.print(current, formatPolicy);

      await printTrustWarnings(client, ctx.extensions.impz.io, ctx.values.name);
    }),
});

/* @internal */
export function listForkWarnings(
  source: string,
  fork: Readonly<Pick<ForkResult, 'name' | 'grantsNotCopied' | 'grantsError'>>,
): string[] {
  const skipped = (fork.grantsNotCopied ?? []).map(
    (each) => `${fork.name}: grant ${each.secret} of ${source} not copied: ${each.reason}`,
  );

  return fork.grantsError === undefined
    ? skipped
    : [...skipped, `${fork.name}: ${fork.grantsError}`];
}

export const forkCommand = defineCommand({
  name: 'fork',
  description:
    "Create an imp from another imp's disk or checkpoint, or its running memory (--memory)",
  args: {
    source: { type: 'positional', description: 'imp to fork', required: true },
    name: { type: 'positional', description: 'name of the new imp', required: true },
    from: { type: 'string', description: 'checkpoint id or label (default: the live disk)' },
    memory: {
      type: 'boolean',
      description:
        "copy the running imp with its memory: the fork wakes with its processes running and a new identity, and ends the source's open exec streams",
    },
    project: {
      ...projectArg,
      description: "the fork's project (default: the source's project)",
    },
    label: {
      ...labelArg,
      description: "KEY=VALUE; give it once per label (default: the source's labels)",
    },
  },
  run: (ctx) =>
    runAction(ctx.extensions.impz, async (client) => {
      if (ctx.values.memory === true && ctx.values.from !== undefined) {
        throw new UsageError(
          '--memory copies a running imp and takes no checkpoint; drop --memory or --from',
        );
      }

      const placement = readPlacementArgs(ctx.values);

      await requirePlacementFeature(client, placement, 'make the fork without them');

      if (ctx.values.memory === true) {
        await requireFeatures(client, { memoryForks: 'not be asked to make a memory fork' });
      }

      const imp = await client.imps.fork({
        source: ctx.values.source,
        name: ctx.values.name,
        ...placement,
        ...(ctx.values.from !== undefined && { checkpoint: ctx.values.from }),
        ...(ctx.values.memory === true && { memory: true }),
      });

      // the fork exists either way, so these warn and the exit stays 0
      for (const warning of listForkWarnings(ctx.values.source, imp)) {
        ctx.extensions.impz.io.printError(`impz: ${warning}`);
      }

      ctx.extensions.impz.print(imp, formatImp);
    }),
});

export const execCommand = defineCommand({
  name: 'exec',
  description: 'Run a command in an imp (impz exec [-t] <name> -- cmd args)',
  args: {
    name: nameArg,
    operands: operandsArg,
    tty: { type: 'boolean', short: 't', description: 'run on a terminal' },
    agent: {
      type: 'boolean',
      description:
        "run as root in the imp's agent, outside its container, with busybox (host-wide manage scope)",
    },
    require: {
      type: 'custom',
      parse: parseRequire,
      conflicts: 'agent',
      description:
        'start the command only if impd can ensure these, or fail and run nothing: broker (comma-separated)',
    },
  },
  run: async (ctx) => {
    const argv = ctx._.includes('--') ? ctx.rest : listOperands(ctx).slice(1);

    if (argv.length === 0) {
      throw new UsageError('exec needs a command: impz exec <name> -- cmd args');
    }

    const code = await runExec(
      {
        host: ctx.extensions.impz.host,
        name: ctx.values.name,
        argv,
        tty: ctx.values.tty === true,
        ...(ctx.values.tty === true && { env: readTermEnv(ctx.extensions.impz.io.env) }),
        ...(ctx.values.agent === true && { outer: true }),
        ...(ctx.values.require !== undefined && { require: ctx.values.require }),
      },
      createExecIO(ctx.extensions.impz.io),
    );

    throw new CommandExitError(code, true);
  },
});

function parseRequire(text: string): ExecRequirement[] {
  const names = text
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');

  const known = new Set<string>(EXEC_REQUIREMENTS);

  const bad = names.find((name) => !known.has(name));

  if (names.length === 0 || bad !== undefined) {
    throw new UsageError(`--require takes ${EXEC_REQUIREMENTS.join(', ')}; not ${bad ?? text}`);
  }

  return EXEC_REQUIREMENTS.filter((name) => names.includes(name));
}

export const consoleCommand = defineCommand({
  name: 'console',
  description: 'Open a shell in an imp, in a session that outlives the terminal (ctrl-] detaches)',
  args: {
    name: nameArg,
    session: {
      type: 'string',
      description: `session to start or attach to (default ${DEFAULT_SESSION} on a terminal); --no-session for a shell that ends with the terminal`,
    },
    'no-session': { type: 'boolean', hidden: true },
    log: {
      type: 'boolean',
      description:
        'impd keeps the output of the session this starts, for impz sessions read-log (docs/guides/client.md#keep-and-read-a-session-log)',
    },
    'detach-key': detachKeyArg,
  },
  run: async (ctx) => {
    const impz = ctx.extensions.impz;
    const session = pickConsoleSession(ctx.values, impz.io.isStdinTerminal);
    const detachKey = parseDetachKey(ctx.values['detach-key']);
    const log = ctx.values.log === true;

    if (log && session === null) {
      throw new UsageError('--log needs a session');
    }

    // an older impd would start the session and keep nothing
    if (log) {
      await runAction(impz, (client) =>
        requireFeatures(client, { sessionLog: 'start the session without a log' }),
      );
    }

    const code = await runExec(
      {
        host: impz.host,
        name: ctx.values.name,
        argv: ['/bin/sh', '-c', CONSOLE_SHELL],
        tty: true,
        env: readTermEnv(impz.io.env),
        ...(session !== null && {
          session: { name: session, attachOnly: false, detachKey, log },
        }),
      },
      createExecIO(impz.io),
    );

    throw new CommandExitError(code, true);
  },
});

interface ConsoleSessionArgs {
  readonly session?: string | undefined;
  readonly 'no-session'?: boolean | undefined;
}

/* @internal */
export function pickConsoleSession(
  args: Readonly<ConsoleSessionArgs>,
  isTerminal: boolean,
): string | null {
  if (args['no-session'] === true || (args.session === undefined && !isTerminal)) {
    return null;
  }

  return requireSessionName(args.session ?? DEFAULT_SESSION);
}
