import { publicParts } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { makeImpFieldReader } from '../api/make-imp-field-reader';
import type { RegisteredPart } from '../api/registered-part';
import type { Config } from '../config';
import type { CheckFit } from '../core/fits/types';
import type { openTableCore } from '../core/tables/open-table-core';
import { isRefused } from '../core/tables/refused';
import type { Trx } from '../core/tables/types';
import { createTurnQueue } from '../core/turns/create-turn-queue';
import { createBackups } from '../features/backups/create-backups';
import { removeRestoreFiles } from '../features/backups/remove-restore-files';
import { createCheckpointPins } from '../features/checkpoints/create-checkpoint-pins';
import { createCheckpointRemoval } from '../features/checkpoints/create-checkpoint-removal';
import { createCheckpoints } from '../features/checkpoints/create-checkpoints';
import { createCommands } from '../features/commands/create-commands';
import { createDashboard } from '../features/dashboard/create-dashboard';
import { readDashboardFile } from '../features/dashboard/read-dashboard-file';
import { createEventsAndOperations } from '../features/events-and-operations/create-events-and-operations';
import type { EventAndOperationDeps } from '../features/events-and-operations/types';
import { createForks } from '../features/forks/create-forks';
import { createGuestServices } from '../features/guest-services/create-guest-services';
import { createHostUpkeep } from '../features/host-upkeep/create-host-upkeep';
import { wireHttpsService } from '../features/https/wire-https-service';
import { createIdleSleep } from '../features/idle-sleep/create-idle-sleep';
import { createImageBuilds } from '../features/image-builds/create-image-builds';
import { emptyUploadFolder } from '../features/image-builds/empty-upload-folder';
import { createLeases } from '../features/leases/create-leases';
import { createMcp } from '../features/mcp/create-mcp';
import type { ExposureStore } from '../features/public-exposure/create-exposure-store';
import { createSessions } from '../features/sessions/create-sessions';
import { createSignIn } from '../features/sign-in/create-sign-in';
import { createEndedSessions } from '../features/sign-in/sessions/create-ended-sessions';
import type { SshSettings } from '../features/ssh/read-ssh-config';
import { wireSsh } from '../features/ssh/wire-ssh';
import { createTunnels } from '../features/tunnels/create-tunnels';
import { createWatchdog } from '../features/watchdog/create-watchdog';
import { readImpById } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { ImpdError } from '../platform/errors/impd-error';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { StartTimer } from '../platform/process/start-timer';
import type { AuthorizedKeys } from '../platform/ssh/authorized-keys';
import { createApiAudit } from '../services/access/audit/api-audit';
import type { ApiAudit } from '../services/access/audit/api-audit';
import { withAuditedImpOpen } from '../services/access/audit/with-audited-imp-open';
import { createLoginKeys } from '../services/access/auth/login-keys';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';
import { createRevocations } from '../services/access/auth/revocations';
import type { Revocations } from '../services/access/auth/revocations';
import type { TokenStore } from '../services/access/auth/token-store';
import { buildNamedAttributes } from '../services/access/build-named-attributes';
import { createAccessProcedures } from '../services/access/create-access-procedures';
import { listCallerImps } from '../services/access/list-caller-imps';
import { openAccessTables } from '../services/access/open-access-tables';
import { isHostManager } from '../services/access/principal/is-host-manager';
import { isImpVisible } from '../services/access/principal/is-imp-visible';
import { isOperationVisible } from '../services/access/principal/is-operation-visible';
import { requireAllowed } from '../services/access/principal/require-allowed';
import type { ImpLists } from '../services/access/types';
import { createGuestActivity } from '../services/guest-activity/create-guest-activity';
import { createImagesPart } from '../services/images/create-images-part';
import type { ImagesPartDeps } from '../services/images/create-images-part';
import { GENERATED_TABLES as IMAGE_TABLES } from '../services/images/generated-tables';
import type { Rows as ImageRows } from '../services/images/generated-tables';
import { createNetworkPolicyPart } from '../services/network-policy/create-network-policy-part';
import { openPolicyTables } from '../services/network-policy/storage/open-policy-tables';
import { createPreparedSessions } from '../services/programs/create-prepared-sessions';
import { createPrograms } from '../services/programs/create-programs';
import { createSecretsAndGrantsPart } from '../services/secrets-and-grants/create-secrets-and-grants-part';
import { createTokenSecrets } from '../services/secrets-and-grants/create-token-secrets';
import { openSecretTables } from '../services/secrets-and-grants/storage/open-secret-tables';
import { createWakeProxy } from '../services/wake-proxy/create-wake-proxy';
import type { ConnectedExecStream } from '../vm/agent-client/exec-stream';
import type { ReadBrokerExecEnv } from '../vm/guest-channels/broker-exec-env';
import { assembleMoves } from './assemble-moves';
import { assemblePublicExposure } from './assemble-public-exposure';
import { assembleTailnetNames } from './assemble-tailnet-names';
import { assembleTelemetry } from './assemble-telemetry';
import { buildLeaseDeps } from './build-lease-deps';
import { createCommandDeps } from './create-command-deps';
import { createSessionDeps } from './create-session-deps';
import type { SessionsAssembly } from './create-sessions-link';
import { createTunnelDeps } from './create-tunnel-deps';
import { createImpdBackground } from './create-write-work';
import folders from './generated-parts/folders.json' with { type: 'json' };
import type { PART_COLUMNS } from './generated-parts/part-columns';
import type { ProgramBindings } from './programs/types';
import { wireProgramBackend } from './programs/wire-program-backend';
import { requireRegisteredParts } from './require-registered-parts';
import type {
  CommandDrivers,
  GuestAssemblies,
  GuestServiceDrivers,
  HttpsAssembly,
  MovesAssembly,
  Part,
  PartTurns,
  TelemetryAssembly,
} from './types';
import { wireGuestServiceDeps } from './wire-guest-service-deps';
import type { GuestServiceCore } from './wire-guest-service-deps';
import { wireHttpsDeps } from './wire-https-deps';

export type { TrustBundle } from '../features/moves/trust/create-trust-bundle';
export { loadOrCreateHostKey } from '../features/moves/trust/load-or-create-host-key';
export type { HostSelf } from '../features/moves/trust/types';
export type { SessionsDeps } from '../features/sessions/types';
export { startOtlpExport } from '../features/telemetry/start-otlp-export';
export { createTemplateOperation } from '../features/templates/create-template-operation';
export { createTemplates } from '../features/templates/create-templates';
export type { TemplateDeps } from '../features/templates/types';
export type { HeldImp } from '../features/watchdog/types';
export { createAccess } from '../services/access/create-access';
export { readValue as readHostIdentity } from '../services/host-identity/read-value';
export { createSecretsAndGrants } from '../services/secrets-and-grants/create-secrets-and-grants';
export type { SecretsAndGrantsDeps } from '../services/secrets-and-grants/create-secrets-and-grants';
export { createWakeProxy } from '../services/wake-proxy/create-wake-proxy';

type Tables = Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>;

export type CheckpointDeps = Omit<Parameters<typeof createCheckpoints>[0], 'pins'>;

export type CommandDeps = Parameters<typeof createCommands>[0];

export type ForkDeps = Parameters<typeof createForks>[0];

export type GuestServiceDeps = Parameters<typeof createGuestServices>[0];

export type HostUpkeepDeps = Parameters<typeof createHostUpkeep>[0];

export type ImageBuildDeps = Parameters<typeof createImageBuilds>[0];

export type ImageCalls = Omit<ImagesPartDeps, 'requireLive'>;

export type LeaseDeps = Parameters<typeof createLeases>[0];

export type McpDeps = Parameters<typeof createMcp>[0];

export type TunnelDeps = Parameters<typeof createTunnels>[0];

type SignInDeps = Parameters<typeof createSignIn>[0];

// what the composition root makes for sign-in before it builds access
export interface SignInAccess {
  readonly oauth: SignInDeps['oauth'];
  readonly dashboardSessions: SignInDeps['sessions'];
}

interface PartCore
  extends
    CommandDrivers,
    GuestAssemblies,
    GuestServiceCore,
    Pick<
      Tables,
      | 'openClaims'
      | 'openHolds'
      | 'appendChange'
      | 'requireOwners'
      | 'transactions'
      | 'files'
      | 'readCredential'
      | 'readViewImps'
    > {
  readonly db: ImpDatabase;
  readonly checkList: () => void;
  readonly exposures: ExposureStore;
  readonly wakeProxy: Parameters<typeof createWakeProxy>[0];

  // null while impd exports no telemetry
  readonly flushSpans: (() => Promise<void>) | null;
  readonly telemetry: TelemetryAssembly;
  readonly turns: PartTurns;
  readonly guestServices: GuestServiceDrivers;
  readonly moves: MovesAssembly;

  // where build contexts wait; undefined where nothing builds
  readonly uploadFolder?: string | undefined;

  // where a restore that was cut off left files; undefined where nothing restores
  readonly dataDir?: string | undefined;
}

interface RuntimeWiring {
  readonly buildUpkeepDeps: (others: readonly Part[]) => HostUpkeepDeps;
  readonly governed: Pick<EventAndOperationDeps, 'operations'> & {
    readonly templateOperation: { readonly definition: { readonly kind: string } };
  };
  readonly access: SignInAccess & {
    readonly authorizedKeys: AuthorizedKeys;
    readonly tokens: TokenStore;
    readonly revocations: Pick<Revocations, 'readSignal'>;
  };
  readonly imps: Parameters<typeof wireSsh>[1]['imps'] &
    Parameters<typeof createAccessProcedures>[0]['imps'] &
    EventAndOperationDeps['imps'] &
    ImpLists;
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly hostId: string;
  readonly fitChecks: { readonly images: CheckFit };
  readonly images: Pick<Part, 'afterImps' | 'loops' | 'listWarnings'>;
  readonly imageCalls: ImageCalls;
  readonly imageBuilds: ImageBuildDeps;
  readonly checkpoints: CheckpointDeps;
  readonly backups: Parameters<typeof createBackups>[0]['service'];
  readonly mcp: McpDeps;
  readonly forks: ForkDeps;
}

interface RightsCalls {
  readonly secrets: Parameters<typeof createSecretsAndGrantsPart>[0];
  readonly policy: Parameters<typeof createNetworkPolicyPart>[0];
}

type RuntimeHost = Pick<Parameters<typeof wireSsh>[1], 'background'> & {
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
};

type SshConfig = SshSettings & Pick<Config, 'dataDir'>;

type RuntimeParts = (
  config: SshConfig & Pick<Config, 'dashboardDir'>,
  host: RuntimeHost,
  wiring: RuntimeWiring,
  rights: RightsCalls,
) => readonly Part[];

export function createParts(
  core: PartCore,
  selection?: 'none',
  httpsOptions?: HttpsAssembly,
  sessionOptions?: SessionsAssembly,
) {
  const secretTables = openSecretTables(core);
  const policyTables = openPolicyTables(core);
  const access = openAccessTables({ ...core, ...createTokenSecrets(secretTables) });
  const imageTables = core.openTables<ImageRows>(IMAGE_TABLES);

  const writeImageMetadata = (trx: Trx, row: ImageRows['own']['image_file_metadata']) =>
    imageTables.insert(trx, 'image_file_metadata', row);

  const revocations = createRevocations();
  const now = core.now ?? core.db.log.now;

  const requireLive: ImagesPartDeps['requireLive'] = (principal, queries = core.db) =>
    requireLiveCredential(queries, principal, now());

  const audit =
    core.createAudit?.(access) ??
    createApiAudit({
      db: access,
      now,
      background: createImpdBackground(),
      readErrorCode: (error) =>
        error instanceof ImpdError ? String(error.code) : 'INTERNAL_SERVER_ERROR',
    });

  const assembleRights = (wiring: RuntimeWiring, rights: RightsCalls) => [
    createAccessProcedures({
      tokens: wiring.access.tokens,
      imps: wiring.imps,
      audit,
      applyGrants: rights.secrets.applyGrants,
    }),
    createSecretsAndGrantsPart(rights.secrets),
    createNetworkPolicyPart(rights.policy),
  ];

  const wakeProxy = createWakeProxy(core.wakeProxy);
  const sessionTurns = createTurnQueue();

  const programs = createPrograms<ImpRecord, ConnectedExecStream>({
    refuseOpenTimeout: (imp, durationMs) =>
      new ImpdError('BAD_GATEWAY', {
        message: `${imp.name}: exec did not open within ${String(durationMs)} ms after setup`,
      }),
    withSession: sessionTurns.runExclusive,
    readCurrent: (id) => readImpById(core.db, id),
    logFailure: (imp, stage, error) => {
      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('program {stage} failed: {error}', { stage, error: getErrorMessage(error) });
    },
  });

  const preparedSessions = createPreparedSessions({ ...core, now });

  const wirePrograms = (
    readExecEnv: ReadBrokerExecEnv,
    startTimer: StartTimer,
  ): ProgramBindings => ({
    createPrograms: wireProgramBackend(
      core.db,
      { programs, preparedSessions },
      readExecEnv,
      startTimer,
    ),
  });

  if (selection === 'none') {
    const createRuntimeParts: RuntimeParts = (_config, _host, ...args) => assembleRights(...args);

    core.checkList();

    core.requireOwners(
      new Set([
        'access',
        'images',
        'network-policy',
        'programs',
        'public-exposure',
        'secrets-and-grants',
      ]),
    );

    return {
      earlyParts: [],
      holdServicePorts: null,
      createRuntimeParts,
      https: null,
      tailnetNames: null,
      publicExposure: null,
      activity: null,
      idleSleep: null,
      watchdog: null,
      sessions: null,
      access,
      secretTables,
      policyTables,
      trust: null,
      writeImageMetadata,
      wakeProxy,
      wirePrograms,
      audit,
      revocations,
    };
  }

  const moves = assembleMoves(core);
  const activity = createGuestActivity();
  const httpsConfig = httpsOptions?.config.https ?? null;

  const site =
    httpsOptions === undefined || httpsConfig === null
      ? null
      : {
          config: httpsConfig,
          https: wireHttpsService({
            ...wireHttpsDeps(httpsConfig, httpsOptions),
            config: httpsConfig,
            imps: core.imps,
            proxy: wakeProxy,
          }),
        };

  const https = site?.https ?? null;
  const publicExposure = assemblePublicExposure(core, wakeProxy, site, now);
  const tailnetNames = assembleTailnetNames(core, wakeProxy);
  const sessions = createSessions(createSessionDeps(core, { programs, now }, sessionOptions));
  const guestServices = createGuestServices(wireGuestServiceDeps(core, core.guestServices));
  const checkpointPins = createCheckpointPins(core);

  const watchdog =
    core.watchdog === undefined
      ? null
      : createWatchdog({
          ...core.watchdog,
          imps: core.imps,
          readViewImps: core.readViewImps,
          stopping: core.stopping,
          holds: core.openHolds('watchdog'),
          files: { ...core.files, listFiles: core.watchdog.listFiles },
          transact: core.transact,
        });

  const endedSessions = createEndedSessions({ ...core, revocations, now });

  const idleSleep =
    core.idleSleep === undefined
      ? null
      : createIdleSleep({ ...core.idleSleep, transact: core.transact, imps: core.imps });

  const services: readonly RegisteredPart<typeof publicParts, Part>[] = [
    activity,
    programs,
    wakeProxy,
  ];

  // the whole list, once createRuntimeParts has made it
  const running: { parts: readonly Part[] } = { parts: [] };

  const features: readonly RegisteredPart<typeof publicParts, Part>[] = [
    https ?? { name: 'https', readHostInfo: () => Promise.resolve(null) },
    tailnetNames,
    watchdog ?? { name: 'watchdog' },
    idleSleep ?? { name: 'idle-sleep' },
    publicExposure,
    assembleTelemetry(core, () => running.parts),
    sessions,
    createCommands(createCommandDeps(core, { programs, preparedSessions, audit, now })),
    createTunnels(createTunnelDeps(core, { audit, now }, core.guestServices.runtime)),
    guestServices,
    createLeases(buildLeaseDeps(core)),
    moves.part,
  ];

  const dataDir = core.dataDir;

  const earlyParts: readonly Part[] = [
    ...['images', 'dashboard', 'mcp', 'secrets-and-grants', 'forks'].map((name) => ({ name })),
    { name: 'checkpoints', hooks: createCheckpointRemoval(core) },
    { name: 'network-policy' },
    { name: 'image-builds', beforeImps: () => emptyUploadFolder(core.uploadFolder) },
    { name: 'sign-in', beforeImps: endedSessions.load },
    {
      name: 'backups',
      ...(dataDir !== undefined && {
        beforeImps: () => Promise.try(removeRestoreFiles, dataDir),
      }),
    },
    ...services,
    ...features,
  ];

  const {
    access: accessFolder,
    ssh: sshFolder,
    'events-and-operations': eventFolder,
    'host-upkeep': upkeepFolder,
    ...earlyFolders
  } = folders;

  core.checkList();

  invariant(sshFolder === 'features', 'No feature folder for SSH');
  invariant(eventFolder === 'features', 'No feature folder for Events and operations');
  invariant(upkeepFolder === 'features', 'No feature folder for Host upkeep');
  invariant(accessFolder === 'services', 'No service folder for Access');

  core.requireOwners(new Set(['access', ...requireRegisteredParts(earlyFolders, earlyParts)]));

  const createRuntimeParts: RuntimeParts = (config, host, wiring, rights) => {
    const others: readonly RegisteredPart<typeof publicParts, Part>[] = [
      ...assembleRights(wiring, rights),
      {
        ...wiring.images,
        ...createImagesPart({ ...wiring.imageCalls, requireLive }),
        checkFit: wiring.fitChecks.images,
      },
      createImageBuilds(wiring.imageBuilds),
      createSignIn({
        ...wiring.access,
        sessions: wiring.access.dashboardSessions,
        endedSessions,
        transact: core.transact,
      }),
      createCheckpoints({ ...wiring.checkpoints, pins: checkpointPins }),
      createBackups({ service: wiring.backups, requireLive }),
      createForks(wiring.forks),
      ...services,
      assembleSsh(config, host, wiring),
      ...features,
      createDashboard({ folder: config.dashboardDir, readFile: readDashboardFile }),
      createMcp(wiring.mcp),
    ];

    const parts = [
      ...others,
      createHostUpkeep(wiring.buildUpkeepDeps(others)),
      assembleEventsAndOperations(core.db, host.clock, wiring, others),
    ];

    requireRegisteredParts(folders, parts);

    running.parts = parts;

    return parts;
  };

  return {
    earlyParts,
    holdServicePorts: async (id: string, hold: DisposableStack) => {
      const held = await guestServices.holdServicePorts(id, hold);

      if (isRefused(held)) {
        throw new ImpdError(held.code, { message: held.message, data: held.data });
      }

      return held;
    },
    createRuntimeParts,
    https,
    tailnetNames,
    publicExposure,
    activity,
    idleSleep,
    watchdog,
    sessions,
    access,
    secretTables,
    policyTables,
    trust: moves.trust,
    writeImageMetadata,
    wakeProxy,
    wirePrograms,
    audit,
    revocations,
  };
}

function assembleSsh(config: SshConfig, host: RuntimeHost, wiring: RuntimeWiring) {
  const now = host.clock.now;

  return wireSsh(config, {
    imps: wiring.imps,
    access: {
      ...createLoginKeys({
        findBound: wiring.access.tokens.findSshKey,
        file: config.sshAuthorizedKeys ? wiring.access.authorizedKeys : null,
        hostId: wiring.hostId,
      }),
      couldReach: (principal, user, ref, nowMs) =>
        isImpVisible(principal, buildNamedAttributes(user, ref, undefined), 'exec', nowMs),
      canExec: (caller, imp, nowMs) => isImpVisible(caller, toImpAttributes(imp), 'exec', nowMs),
      readRevocation: wiring.access.revocations.readSignal,
    },
    background: host.background,
    now,
    recordWakeRefusal: wiring.audit.record,
    recordOpen: (call, open) =>
      withAuditedImpOpen(
        { audit: wiring.audit, readImp: wiring.imps.readImpRecord, now },
        call,
        open,
      ),
  });
}

// An event shows an imp with the fields that every other part adds.
function assembleEventsAndOperations(
  db: ImpDatabase,
  clock: RuntimeHost['clock'],
  wiring: RuntimeWiring,
  others: readonly Part[],
) {
  const now = clock.now;
  const readFields = makeImpFieldReader(publicParts, others, clock);

  return createEventsAndOperations({
    access: {
      isHostManager,
      isImpVisible,
      isOperationVisible,
      requireAllowed,
      requireLive: (principal, queries = db) => requireLiveCredential(queries, principal, now()),
    },
    imps: wiring.imps,
    operations: wiring.governed.operations,
    askedKinds: [wiring.governed.templateOperation.definition.kind],
    clock,
    db,
    now,
    listCallerImps: (caller) => listCallerImps(wiring.imps, caller),
    readEventViews: (listed) =>
      readFields === null ? Promise.resolve(listed) : readFields(listed, [], null),
  });
}
