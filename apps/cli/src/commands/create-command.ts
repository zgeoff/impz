import { EGRESS_MODE_TRAITS, formatImpRef, isManageOnAll } from '@impz/api';
import type { ExposeResult, Imp } from '@impz/api';
import { requireFeatures } from '@impz/client';
import { authArgs } from '../args/auth-args';
import { cpuLimitArg, cpuWeightArg, readCpuArgs } from '../args/read-cpu-args';
import { labelArg, projectArg, readPlacementArgs } from '../args/read-placement-args';
import { requirePlacementFeature } from '../args/require-placement-feature';
import type { ImpzExtension } from '../cli/build-impz-plugin';
import { defineCommand } from '../cli/define-command';
import { RefusedError } from '../cli/refused-error';
import { formatError, runAction, toCallError } from '../cli/run-action';
import { UsageError } from '../cli/usage-error';
import type { CliConfig } from '../config/cli-config';
import { createImpClient } from '../config/create-imp-client';
import type { ImpClient } from '../config/create-imp-client';
import { buildRanking, createPlaced, readHostProbe } from '../hosts/create-placed';
import type { PlaceRequest } from '../hosts/create-placed';
import { listSavedTargets, runOnHosts } from '../hosts/run-on-hosts';
import type { SavedTarget } from '../hosts/run-on-hosts';
import { createImp } from '../operations/create-imp';
import { formatExposeResult } from '../output/format-expose-result';
import { formatImp } from '../output/format-imp';
import { printTrustWarnings } from '../output/print-trust-warnings';
import { parsePolicy } from '../parse/parse-policy';
import { parsePublicAuth } from '../parse/parse-public-auth';
import { parseCount, parseSize } from '../parse/parse-size';

export const createCommand = defineCommand({
  name: 'create',
  description: 'Create an imp and boot it',
  args: {
    name: {
      type: 'positional',
      description: 'imp name (generated when left out)',
      required: false,
    },
    project: projectArg,
    label: labelArg,
    image: { type: 'string', description: 'image name' },
    cpus: { type: 'string', description: 'vCPU count' },
    memory: { type: 'string', description: 'memory: MiB, or with a unit (512m, 2g)' },
    'max-memory': {
      type: 'string',
      description: 'what the guest may grow to under pressure, at most 4 × memory',
    },
    disk: { type: 'string', description: 'disk size, with a unit (64g); 32g by default' },
    'http-port': { type: 'string', description: 'guest port the proxy forwards to (default 8080)' },
    policy: {
      type: 'string',
      description: 'egress policy: open (default), public (the internet only), box or none',
    },
    allow: {
      type: 'string',
      description: 'what a box may reach: hosts, *.domains, IP addresses or CIDRs, comma-separated',
    },
    'cpu-limit': cpuLimitArg,
    'cpu-weight': cpuWeightArg,
    public: { type: 'boolean', description: 'serve it to the internet too, as impz expose does' },
    ...authArgs,
    net: { type: 'string', description: 'networks to join, comma-separated (see impz networks)' },
    backup: {
      type: 'boolean',
      negatable: true,
      default: true,
      description:
        'hold the imp in the host’s backups (--no-backup leaves its disk and checkpoints out of every backup, for its life)',
    },
    place: {
      type: 'boolean',
      description: 'create it on the saved host with the most free RAM (see impz hosts list)',
    },
  },
  run: async (ctx) => {
    const request = readCreateRequest(ctx.values, ctx.extensions.impz.host);

    if (ctx.values.place !== true) {
      await runAction(ctx.extensions.impz, (client, config) =>
        runCreate(client, ctx.extensions.impz, request, { config, placed: null }),
      );

      return;
    }

    if (ctx.extensions.impz.host !== null) {
      throw new UsageError('--place picks among the saved hosts; drop --host');
    }

    await runPlacedCreate(ctx.extensions.impz, request);
  },
});

// the contract's input types the labels as unknown, which the schema checks
type CreateInput = Readonly<
  Omit<Parameters<ImpClient['imps']['create']>[0], 'networks' | 'labels'>
> & {
  readonly networks?: readonly string[];
  readonly labels?: Readonly<Record<string, string>>;
};

type ExposeAuth = ReturnType<typeof parsePublicAuth>;

interface CreateRequest {
  readonly input: CreateInput;

  // the saved host that --host names, which a command to run next must name too
  readonly host: string | null;
  readonly auth: ExposeAuth | null;
}

interface CreateArgs extends Readonly<Record<string, unknown>> {
  readonly name?: string | undefined;
  readonly project?: string | undefined;
  readonly label?: readonly string[] | undefined;
  readonly image?: string | undefined;
  readonly cpus?: string | undefined;
  readonly memory?: string | undefined;
  readonly 'max-memory'?: string | undefined;
  readonly disk?: string | undefined;
  readonly 'http-port'?: string | undefined;
  readonly policy?: string | undefined;
  readonly allow?: string | undefined;
  readonly 'cpu-limit'?: string | undefined;
  readonly 'cpu-weight'?: string | undefined;
  readonly public?: boolean | undefined;
  readonly auth?: string | undefined;
  readonly user?: string | undefined;
  readonly net?: string | undefined;
  readonly backup?: boolean | undefined;
}

function readCreateRequest(args: CreateArgs, host: string | null): CreateRequest {
  const policy = parsePolicy(args.policy, args.allow);
  const networks = args.net?.split(',').map((network) => network.trim());
  const isPublic = args.public === true;

  if (!isPublic && (args.auth !== undefined || args.user !== undefined)) {
    throw new UsageError('--auth and --user need --public');
  }

  const input: CreateInput = {
    ...(args.name !== undefined && { name: args.name }),
    ...readPlacementArgs(args),
    ...(args.image !== undefined && { image: args.image }),
    ...(args.cpus !== undefined && { vcpus: parseCount(args.cpus, 'cpus') }),
    ...(args.memory !== undefined && { memoryMib: parseSize(args.memory) }),
    ...(args['max-memory'] !== undefined && { maxMemoryMib: parseSize(args['max-memory']) }),
    ...(args.disk !== undefined && { diskMib: parseSize(args.disk) }),
    ...(args['http-port'] !== undefined && {
      httpPort: parseCount(args['http-port'], 'http-port'),
    }),
    ...(policy !== undefined && { policy }),
    ...readCpuArgs(args),
    ...(networks !== undefined && { networks }),
    ...(args.backup === false && { backup: false }),
  };

  return {
    input,
    host,
    auth: isPublic ? parsePublicAuth(args.auth, args.user) : null,
  };
}

interface CreateTarget {
  readonly config: CliConfig;

  // the host that --place picked
  readonly placed: SavedTarget | null;
}

async function runCreate(
  client: ImpClient,
  impz: Pick<ImpzExtension, 'io' | 'print'>,
  request: CreateRequest,
  target: CreateTarget,
): Promise<void> {
  const io = impz.io;
  const placed = target.placed;
  const input = request.input;
  const auth = request.auth;
  const host = placed?.host ?? null;

  // expose needs manage on the host, and impd checks it again on the call;
  // placement already checked it on every host it ranked
  if (auth !== null && placed === null) {
    const identity = await client.tokens.whoami();

    if (!isManageOnAll(identity)) {
      throw new RefusedError(
        'FORBIDDEN',
        '--public needs a token with manage scope on the host; this one is limited',
      );
    }
  }

  await requirePlacementFeature(client, input, 'make a plain imp without them');

  await requireFeatures(client, {
    ...(input.policy !== undefined &&
      EGRESS_MODE_TRAITS[input.policy.mode].isPublic && {
        publicEgress: 'refuse the public egress policy',
      }),
    ...(input.backup === false && { backupOptOut: 'back the imp up anyway' }),
  });

  const { networks, ...fields } = input;

  const imp = await createImp(client, io, {
    input: { ...fields, ...(networks !== undefined && { networks: [...networks] }) },
    host: placed?.host ?? request.host,
    expose: auth,
  });

  let exposed: ExposeResult | null = null;

  try {
    if (networks !== undefined) {
      await printTrustWarnings(client, io, imp.id);
    }

    exposed = auth === null ? null : await client.imps.expose({ name: imp.id, ...auth });
  } catch (error) {
    throw printCreatedFailure(impz, { imp, config: target.config, error });
  }

  // the plain create prints the imp alone
  const output =
    host === null && exposed === null
      ? imp
      : { ...(host !== null && { host }), imp, ...(exposed !== null && { public: exposed }) };

  impz.print(output, () =>
    exposed === null ? formatImp(imp) : `${formatImp(imp)}\n${formatExposeResult(exposed)}`,
  );
}

interface CreatedFailure {
  readonly imp: Imp;

  // its host is null for an impd that no saved host names
  readonly config: CliConfig;
  readonly error: unknown;
}

// The imp exists, so the output names it. The error has a class of its own, because placement must
// not try the next host for it.
function printCreatedFailure(
  impz: Pick<ImpzExtension, 'print'>,
  failure: CreatedFailure,
): RefusedError {
  const message = formatError(failure.error, failure.config);
  const host = failure.config.host;

  impz.print({ host, imp: failure.imp, error: message }, null);

  const where = host === null ? '' : ` on ${host}`;

  return new RefusedError(
    'CREATED_NOT_SET_UP',
    `${formatImpRef(failure.imp)} was created${where}; ${message}`,
    { cause: failure.error },
  );
}

async function runPlacedCreate(
  impz: Pick<ImpzExtension, 'io' | 'print'>,
  request: CreateRequest,
): Promise<void> {
  const io = impz.io;
  const targets = listSavedTargets(io.env, io.printError);
  const place = toPlaceRequest(request);

  const answers = await runOnHosts(
    targets,
    (client, signal) => readHostProbe(client, signal, place),
    io.clock.schedule,
  );

  const ranking = buildRanking(answers, place);

  for (const dropped of ranking.dropped) {
    io.printError(`impz: ${dropped.host}: skipped: ${dropped.reason}`);
  }

  if (ranking.ranked.length === 0) {
    throw new RefusedError('NO_HOST_FITS', 'no saved host can take the imp');
  }

  let config: CliConfig | null = null;

  try {
    await createPlaced(
      ranking.ranked,
      async (host) => {
        const target = targets.find((saved) => saved.host === host);

        if (target === undefined) {
          throw new Error(`no saved host ${host}`);
        }

        config = target.config;

        io.printError(`impz: placing on ${host}`);

        await runCreate(createImpClient(target.config), impz, request, {
          config: target.config,
          placed: target,
        });
      },
      (host, message) => {
        io.printError(`impz: ${host}: ${message}; trying the next host`);
      },
    );
  } catch (error) {
    throw config === null ? error : toCallError(error, config);
  }
}

function toPlaceRequest(request: CreateRequest): PlaceRequest {
  const input = request.input;

  return {
    name: input.name ?? null,
    project: input.project ?? null,
    labels: input.labels ?? {},
    image: input.image ?? null,

    // impd refuses an elastic imp whose max passes its budget
    memoryMib: input.maxMemoryMib ?? input.memoryMib ?? null,
    cpuLimit: input.cpuLimit ?? null,
    policyMode: input.policy?.mode ?? null,
    networks: input.networks ?? [],
    needsWholeHost: request.auth !== null || input.networks !== undefined,
  };
}
