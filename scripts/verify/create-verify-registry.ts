import { join } from 'node:path';
import { WringerError, createHostUploader, createWringer, local } from '@wringer/core';
import type { DriverConfigContext, LaunchContext, LaunchPlan, Wringer } from '@wringer/core';
import { http } from '@wringer/http';
import { mcp } from '@wringer/mcp';
import { stream } from '@wringer/stream';
import { terminal } from '@wringer/terminal';
import * as z from 'zod';
import { buildMCPConfig } from './build-mcp-config.ts';
import { buildTerminalConfig } from './build-terminal-config.ts';
import { checkHost } from './check-host.ts';
import { checkMCPRoute } from './check-mcp-route.ts';
import { checkServiceClient } from './check-service-client.ts';
import {
  LAUNCH_TARGETS,
  PROD_CLIENT_NAME,
  PROD_CLIENT_SCOPE,
  PROD_SECRET_ENV,
  RUN_DIRECTORY_ENV,
  SERVICE_CLIENT_NAME,
  SERVICE_CLIENT_SCOPE,
  SERVICE_SECRET_ENV,
} from './constants.ts';
import { createImp } from './create-imp.ts';
import { createProjectImp } from './create-project-imp.ts';
import { createServiceClient } from './create-service-client.ts';
import { listImages } from './list-images.ts';
import { listImps } from './list-imps.ts';
import { listKeptCheckpoints } from './list-kept-checkpoints.ts';
import { makeLaunchCommand } from './make-launch-command.ts';
import { parseProdEndpoints } from './parse-prod-endpoints.ts';
import { readGuestArch } from './read-guest-arch.ts';
import { readImpEvents } from './read-imp-events.ts';
import { readImp } from './read-imp.ts';
import { removeImp } from './remove-imp.ts';
import { parseRunEndpoints } from './run-endpoints.ts';
import { runImpCommand } from './run-imp-command.ts';
import { sleepImpById } from './sleep-imp-by-id.ts';
import { sleepImp } from './sleep-imp.ts';
import { tryHostTrust } from './try-host-trust.ts';
import { tryMoveSet } from './try-move-set.ts';
import { tryTokenGrants } from './try-token-grants.ts';
import { tryUnknownField } from './try-unknown-field.ts';
import { unpinKeptCheckpoint } from './unpin-kept-checkpoint.ts';

const impName = z.string().regex(/^wv-[a-z0-9-]+$/u, 'Name a verify imp wv-<name>.');
const nameInput = z.strictObject({ name: impName });
const tokenGrantsInput = z.strictObject({ covered: impName, outside: impName });

const moveSetData = z.strictObject({
  moveSets: z.boolean(),
  refused: z.string(),
  message: z.string(),
});

const tokenGrantsData = z.strictObject({
  grants: z.array(z.unknown()),
  listed: z.array(z.string()),
  outside: z.string(),
  deleted: z.boolean(),
});

const hostTrustData = z.strictObject({
  issuer: z.string(),
  thumbprint: z.string(),
  listed: z.array(z.string()),
  url: z.string().nullable(),
  grantsKept: z.array(z.boolean()),
  refused: z.string(),
  refusedUrl: z.string(),
  remaining: z.array(z.string()),
});

const unknownFieldData = z.strictObject({ refused: z.string(), keys: z.array(z.string()) });

// a verify imp's name, or project/name for one in a verify project
const impRef = z
  .string()
  .regex(
    /^(?:wv-[a-z0-9-]+\/)?wv-[a-z0-9-]+$/u,
    'Name a verify imp wv-<name> or wv-<project>/wv-<name>.',
  );

const refInput = z.strictObject({ name: impRef });

const projectImpInput = z.strictObject({
  name: impName,
  project: z.string().regex(/^wv-[a-z0-9]+$/u, 'Name a verify project wv-<project>.'),
  label: z.string().regex(/^[a-z0-9._-]+=[a-z0-9._-]+$/u, 'Give one label as key=value.'),
});

const checkpointInput = z.strictObject({ checkpoint: z.string().min(1) });
const commandInput = z.strictObject({ name: impName, command: z.string().min(1) });
const noInput = z.strictObject({});
const impData = z.strictObject({ name: z.string(), state: z.string() });
const removedData = z.strictObject({ removed: z.string(), existed: z.boolean() });
const releasedData = z.strictObject({ released: z.string(), existed: z.boolean() });

const keptCheckpoint = z.strictObject({
  id: z.string(),
  originImpId: z.string(),
  pinned: z.boolean(),
});

const keptData = z.strictObject({ checkpoints: z.array(keptCheckpoint) });
const impsData = z.strictObject({ imps: z.array(impData) });

const placedImpData = z.strictObject({
  name: z.string(),
  project: z.string().nullable(),
  labels: z.record(z.string(), z.string()),
  url: z.string(),
});

const imageData = z.strictObject({ name: z.string(), arch: z.string() });
const imagesData = z.strictObject({ images: z.array(imageData) });
const guestArchData = z.strictObject({ guestArch: z.string().nullable() });

const commandData = z.strictObject({
  exitCode: z.number().int().nullable(),
  stdout: z.string(),
  stderr: z.string(),
});

const eventStep = z.strictObject({
  ev: z.string(),
  reason: z.string().nullable(),
  state: z.string(),
});

const eventsData = z.strictObject({ events: z.array(eventStep) });
const healthSchema = z.object({ status: z.literal('ok'), ready: z.boolean() });
const toolsData = z.strictObject({ tools: z.number().int() });
const routeData = z.strictObject({ url: z.string() });

// The registry's name is not `impz`: gunshi reads a command group named like the program as the
// program itself.
export function createVerifyRegistry(): Wringer {
  return createWringer({ name: 'impz-verify' })
    .use(http({}))
    .use(stream({}))
    .use(terminal({ cols: 120, rows: 30 }))
    .use(mcp({}))
    .target('local', {
      mode: 'launch',
      access: 'read-write',
      evidence: 'upload',
      host: local(),
      launch: (ctx) => createLaunchPlan(ctx, 'run-local-impd.ts', null),
      drivers: {
        http: () => ({ healthPath: '/health' }),
        stream: buildStreamConfig,
        terminal: readTerminalConfig,
        mcp: buildRunMCPConfig,
      },
    })
    .target('local-kvm', {
      mode: 'launch',
      access: 'read-write',
      evidence: 'upload',
      host: local(),
      launch: (ctx) => createLaunchPlan(ctx, 'run-kvm-impd.ts', 'remove-kvm-instance.ts'),
      drivers: {
        http: () => ({ healthPath: '/health' }),
        stream: buildStreamConfig,
        terminal: readTerminalConfig,
        mcp: buildRunMCPConfig,
      },
    })
    .target('prod', {
      mode: 'attach',
      access: 'read-only',
      refusalHint:
        'prod is the deployed impd, and it is read-only. Leave the write undone, run no `done` there, and report the write you needed.',
      host: local(),
      endpoints: () => parseProdEndpoints(process.env),
      drivers: {
        mcp: (ctx) =>
          buildMCPConfig(z.url().parse(ctx.endpoints['mcp']), {
            name: PROD_CLIENT_NAME,
            secretEnv: PROD_SECRET_ENV,
            scope: PROD_CLIENT_SCOPE,
          }),
      },
    })
    .action({
      name: 'create-imp',
      summary: 'Create the imp from the tiny image, as an operator with the root token',
      effect: 'write',
      targets: LAUNCH_TARGETS,
      input: nameInput,
      data: impData,
      run: (input, ctx) => createImp(ctx.endpoints, input.name),
    })
    .action({
      name: 'create-project-imp',
      summary:
        'Create the imp from the tiny image in a project, with one label, as an operator with the root token',
      effect: 'write',
      targets: LAUNCH_TARGETS,
      input: projectImpInput,
      data: impData,
      run: (input, ctx) => createProjectImp(ctx.endpoints, input),
    })
    .action({
      name: 'sleep-imp',
      summary: 'Put the imp to sleep, as an operator with the root token',
      effect: 'write',
      targets: LAUNCH_TARGETS,
      input: nameInput,
      data: impData,
      run: (input, ctx) => sleepImp(ctx.endpoints, input.name),
    })
    .action({
      name: 'sleep-imp-by-id',
      summary:
        'Put the imp to sleep by its ID, which it reads first, as an operator with the root token',
      effect: 'write',
      targets: LAUNCH_TARGETS,
      input: nameInput,
      data: impData,
      run: (input, ctx) => sleepImpById(ctx.endpoints, input.name),
    })
    .action({
      name: 'destroy-imp',
      summary:
        'Destroy the imp, as an operator with the root token; an imp already gone is a no-op',
      effect: 'write',
      targets: LAUNCH_TARGETS,
      input: refInput,
      data: removedData,
      run: (input, ctx) => removeImp(ctx.endpoints, input.name),
    })
    .action({
      name: 'try-token-grants',
      summary:
        'Make a token with one exec grant on the covered imp, list the imps with it, ask it for the outside imp, and delete the token',
      effect: 'write',
      targets: LAUNCH_TARGETS,
      input: tokenGrantsInput,
      data: tokenGrantsData,
      run: (input, ctx) => tryTokenGrants(ctx.endpoints, input.covered, input.outside),
    })
    .action({
      name: 'try-host-trust',
      summary:
        "Read this host's key, trust a new key as wv-peer with a URL, list it with the URL, trust it again with and without isGrantsKept, be refused a second key under that name and the same key under another URL, untrust it and list none",
      effect: 'write',
      targets: LAUNCH_TARGETS,
      input: noInput,
      data: hostTrustData,
      run: (_input, ctx) => tryHostTrust(ctx.endpoints),
    })
    .action({
      name: 'try-move-set',
      summary:
        'Read whether the host takes moves over sets, and ask it to move the imp to a host it does not trust, which it refuses before it touches the imp',
      effect: 'write',
      targets: LAUNCH_TARGETS,
      input: nameInput,
      data: moveSetData,
      run: (input, ctx) => tryMoveSet(ctx.endpoints, input.name),
    })
    .action({
      name: 'try-unknown-field',
      summary:
        'Read an imp with a field that imps.get does not define, and report the refusal code and the keys it names',
      effect: 'write',
      targets: LAUNCH_TARGETS,
      input: noInput,
      data: unknownFieldData,
      run: (_input, ctx) => tryUnknownField(ctx.endpoints),
    })
    .action({
      name: 'unpin-kept-checkpoint',
      summary:
        'Drop every pin of a checkpoint that outlived its imp, as an operator with the root token; one already gone is a no-op',
      effect: 'write',
      targets: LAUNCH_TARGETS,
      input: checkpointInput,
      data: releasedData,
      run: (input, ctx) => unpinKeptCheckpoint(ctx.endpoints, input.checkpoint),
    })
    .action({
      name: 'exec-imp',
      summary: 'Run `sh -c` with the command in the imp, which wakes it; needs local-kvm',
      effect: 'write',
      targets: ['local-kvm'],
      input: commandInput,
      data: commandData,
      run: (input, ctx) => runImpCommand(ctx.endpoints, input.name, input.command),
    })
    .command({
      path: ['imps', 'list'],
      summary: 'List every imp with its state, as an operator with the root token',
      effect: 'read',
      args: noInput,
      data: impsData,
      run: makeLaunchCommand((_args, ctx) => listImps(ctx.endpoints)),
    })
    .command({
      path: ['imps', 'get'],
      summary:
        'Read one imp by its name or project/name, with its project, labels and URL, as an operator with the root token',
      effect: 'read',
      args: refInput,
      data: placedImpData,
      run: makeLaunchCommand((args, ctx) => readImp(ctx.endpoints, args.name)),
    })
    .command({
      path: ['checkpoints', 'kept'],
      summary:
        'List the checkpoints that a pin keeps after their imp was destroyed, as an operator with the root token',
      effect: 'read',
      args: noInput,
      data: keptData,
      run: makeLaunchCommand((_args, ctx) => listKeptCheckpoints(ctx.endpoints)),
    })
    .command({
      path: ['images', 'list'],
      summary: 'List every image with its architecture, as an operator with the root token',
      effect: 'read',
      args: noInput,
      data: imagesData,
      run: makeLaunchCommand((_args, ctx) => listImages(ctx.endpoints)),
    })
    .command({
      path: ['system', 'guest-arch'],
      summary: 'Read the architecture of the guests the host boots, from the system info',
      effect: 'read',
      args: noInput,
      data: guestArchData,
      run: makeLaunchCommand((_args, ctx) => readGuestArch(ctx.endpoints)),
    })
    .command({
      path: ['imp-events'],
      summary:
        'List the events of the imp that `impz events` printed since `use` marked the stream, in order',
      effect: 'read',
      args: nameInput,
      data: eventsData,
      run: makeLaunchCommand((args, ctx) => readImpEvents(ctx.drivers.stream, args.name)),
    })
    .check({
      name: 'host',
      targets: LAUNCH_TARGETS,
      input: noInput,
      data: z.null(),
      timeoutMs: 1000,
      run: (_input, ctx) => checkHost(ctx.endpoints),
    })
    .check({
      name: 'impd-ready',
      targets: LAUNCH_TARGETS,
      input: noInput,
      data: z.null(),
      timeoutMs: 10_000,
      run: async (_input, ctx) => {
        const response = await ctx.drivers.http.request({ path: '/health' });

        const health = healthSchema.parse(response.json);

        if (!health.ready) {
          throw new WringerError('check-failed', {
            message: 'impd answers /health but is not ready',
          });
        }

        return null;
      },
    })
    .check({
      name: 'mcp-route',
      input: noInput,
      data: routeData,
      timeoutMs: 10_000,
      run: (_input, ctx) => checkMCPRoute(ctx.endpoints, ctx.signal),
    })
    .check({
      name: 'service-client',
      input: noInput,
      data: toolsData,
      timeoutMs: 15_000,
      run: (_input, ctx) => checkServiceClient(ctx.drivers.mcp),
    })
    .feature(
      {
        name: 'imp-lifecycle',
        summary:
          'Create, list, sleep, wake, stop and destroy an imp, in a project with labels, and follow it in `impz events`',
        area: 'Imps',
      },
      {
        name: 'images-and-templates',
        summary: 'List the images and the guest architecture, and make a template from an imp',
        area: 'Imps',
      },
      {
        name: 'dashboard',
        summary:
          "Load the dashboard at /ui/, and manage imps in the browser (can't be driven: no browser driver)",
        area: 'Imps',
      },
      {
        name: 'moves-and-backups',
        summary:
          "Move an imp to another host, and back imps up off the host (can't be driven: a run starts one host and sets no backup repository)",
        area: 'Imps',
      },
      {
        name: 'tokens-and-grants',
        summary: 'Make a token whose grants limit the imps it sees, and delete it',
        area: 'Access',
      },
      {
        name: 'host-trust',
        summary: "Read this host's key, and trust and untrust another host's key",
        area: 'Access',
      },
      {
        name: 'secrets-and-broker',
        summary:
          'Store a secret on the host and grant it to an imp, whose requests the broker signs, on a real VM',
        area: 'Access',
      },
      {
        name: 'mcp-service-client',
        summary:
          'As a service client on the public MCP route, list the tools, read and create imps in its scope, and be refused the rest',
        area: 'MCP',
      },
      {
        name: 'exec-and-files',
        summary:
          'Run commands in an imp, copy files in and out, and keep services running, on a real VM',
        area: 'Inside an imp',
      },
      {
        name: 'sleep-wake',
        summary: 'Sleep an imp and wake it with its files and processes as they were, on a real VM',
        area: 'Inside an imp',
      },
      {
        name: 'network-policy',
        summary:
          'Set what an imp may reach, and see the guest reach it or be refused, on a real VM',
        area: 'Inside an imp',
      },
      {
        name: 'checkpoints-and-forks',
        summary:
          'Checkpoint an imp, roll it back, fork it from a checkpoint or with its memory, and keep a pinned checkpoint after the imp, on a real VM',
        area: 'Checkpoints and forks',
      },
    )
    .hook(
      'upload',
      createHostUploader({ urlEnv: 'CLOUD_FILES_URL', tokenEnv: 'CLOUD_FILES_TOKEN' }),
    )
    .build();
}

const scriptsDir = import.meta.dir;

// The launch plan mints the run's service client, so each run's MCP sign-in is its own. The stop
// command, when the target has one, runs before the app's SIGTERM.
function createLaunchPlan(ctx: LaunchContext, app: string, stop: string | null): LaunchPlan {
  return {
    command: [process.execPath, join(scriptsDir, app)],
    env: { [RUN_DIRECTORY_ENV]: ctx.runDirectory, ...createServiceClient() },
    ...(stop === null ? {} : { stop: [process.execPath, join(scriptsDir, stop)] }),
    ready: (line) => (line['event'] === 'ready' ? parseRunEndpoints(line) : null),
  };
}

function buildStreamConfig(ctx: DriverConfigContext) {
  const run = parseRunEndpoints(ctx.endpoints);

  return {
    sources: {
      events: {
        command: ['env', `XDG_CONFIG_HOME=${run.configHome}`, join(run.bin, 'impz'), 'events'],
      },
    },
  };
}

function readTerminalConfig(ctx: DriverConfigContext) {
  return buildTerminalConfig(ctx.endpoints, process.env['PATH'] ?? '');
}

function buildRunMCPConfig(ctx: DriverConfigContext) {
  return buildMCPConfig(parseRunEndpoints(ctx.endpoints).mcp, {
    name: SERVICE_CLIENT_NAME,
    secretEnv: SERVICE_SECRET_ENV,
    scope: SERVICE_CLIENT_SCOPE,
  });
}
