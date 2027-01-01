import type { publicParts } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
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
import { openBrokerTables } from '../features/credential-broker/audit/open-broker-tables';
import type { BrokerService } from '../features/credential-broker/broker-service';
import { createCredentialBrokerPart } from '../features/credential-broker/create-credential-broker-part';
import { createDashboard } from '../features/dashboard/create-dashboard';
import { readDashboardFile } from '../features/dashboard/read-dashboard-file';
import { createEventsAndOperations } from '../features/events-and-operations/create-events-and-operations';
import { createForks } from '../features/forks/create-forks';
import { createGuestServices } from '../features/guest-services/create-guest-services';
import { createHostUpkeep } from '../features/host-upkeep/create-host-upkeep';
import { wireHttpsService } from '../features/https/wire-https-service';
import { createIdleSleep } from '../features/idle-sleep/create-idle-sleep';
import { createImageBuilds } from '../features/image-builds/create-image-builds';
import { emptyUploadFolder } from '../features/image-builds/empty-upload-folder';
import { createImpsAPI } from '../features/imps-api/create-imps-api';
import { createLeases } from '../features/leases/create-leases';
import { createMcp } from '../features/mcp/create-mcp';
import type { ExposureStore } from '../features/public-exposure/create-exposure-store';
import { createSessions } from '../features/sessions/create-sessions';
import { createSignIn } from '../features/sign-in/create-sign-in';
import type { createImpdMcpAuth } from '../features/sign-in/oauth/create-impd-mcp-auth';
import { createEndedSessions } from '../features/sign-in/sessions/create-ended-sessions';
import { createSsh } from '../features/ssh/create-ssh';
import type { SshSettings } from '../features/ssh/read-ssh-config';
import type { SshDeps } from '../features/ssh/types';
import { readServePorts } from '../features/tailnet-names/read-serve-ports';
import type { createTemplates } from '../features/templates/create-templates';
import { createTunnels } from '../features/tunnels/create-tunnels';
import { createWatchdog } from '../features/watchdog/create-watchdog';
import type { ImpDatabase } from '../platform/db/open-database';
import { ImpdError } from '../platform/errors/impd-error';
import { SECURE_SESSION_COOKIE, SESSION_COOKIE } from '../platform/http/session-cookie';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { StartTimer } from '../platform/process/start-timer';
import { writeFileDurably, writeToDisk } from '../platform/process/write-file-durably';
import type { AuthorizedKeys } from '../platform/ssh/authorized-keys';
import { createApiAudit } from '../services/access/audit/api-audit';
import type { ApiAudit } from '../services/access/audit/api-audit';
import { readAuditView } from '../services/access/audit/read-audit-view';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';
import { createRevocations } from '../services/access/auth/revocations';
import type { Revocations } from '../services/access/auth/revocations';
import type { TokenStore } from '../services/access/auth/token-store';
import { createAccessProcedures } from '../services/access/create-access-procedures';
import { openAccessTables } from '../services/access/open-access-tables';
import { createGuestActivity } from '../services/guest-activity/create-guest-activity';
import { readValue } from '../services/host-identity/read-value';
import type { HostIdentity } from '../services/host-identity/read-value';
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
import { buildBackupPaths } from '../vm/storage/build-imp-paths';
import { assembleMoves } from './assemble-moves';
import { assemblePublicExposure } from './assemble-public-exposure';
import { assembleTailnetNames } from './assemble-tailnet-names';
import { assembleTelemetry } from './assemble-telemetry';
import { buildCheckpointStore } from './build-checkpoint-store';
import { buildImpdLog } from './build-impd-log';
import { buildLeaseDeps } from './build-lease-deps';
import { createCommandDeps } from './create-command-deps';
import { createProgramAccess } from './create-program-access';
import { createSessionDeps } from './create-session-deps';
import type { SessionsAssembly } from './create-sessions-link';
import { createSshDeps } from './create-ssh-deps';
import { createTunnelDeps } from './create-tunnel-deps';
import { createImpdBackground } from './create-write-work';
import folders from './generated-parts/folders.json' with { type: 'json' };
import type { PART_COLUMNS } from './generated-parts/part-columns';
import { addBrokerSetUp } from './programs/add-broker-set-up';
import { requireRegisteredParts } from './require-registered-parts';
import { TABLES_ONLY_OWNERS } from './tables-only-owners';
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
import { wireEventAndOperationDeps } from './wire-event-and-operation-deps';
import type { EventAndOperationWiring } from './wire-event-and-operation-deps';
import { wireGuestServiceDeps } from './wire-guest-service-deps';
import type { GuestServiceCore } from './wire-guest-service-deps';
import { wireHttpsDeps } from './wire-https-deps';
import type { WiredImpViews } from './wire-imp-views';
import { wireImpsAPIDeps } from './wire-imps-api-deps';
import type { ImpsAPIWiring } from './wire-imps-api-deps';
import { wireWatchdogDeps } from './wire-watchdog-deps';

export { createBackupOperations } from '../features/backups/create-backup-operations';
export type { BackupImp, BackupPorts, DatabaseCopy } from '../features/backups/types';
export type { HeldImp as HeldBackupImp } from '../features/backups/types';
export { createCleanUpOperation } from '../features/host-upkeep/create-clean-up-operation';
export { loadOrCreateHostKey } from '../features/moves/trust/load-or-create-host-key';
export type { HostSelf } from '../features/moves/trust/types';
export { createBaseViews } from '../features/imps-api/create-base-views';
export type { BaseViewDeps, SeenImp } from '../features/imps-api/types';
export type { SessionsDeps } from '../features/sessions/types';
export type { SshDeps } from '../features/ssh/types';
export { startOtlpExport } from '../features/telemetry/start-otlp-export';
export { createTemplateOperation } from '../features/templates/create-template-operation';
export { createTemplates } from '../features/templates/create-templates';
export type { TemplateDeps } from '../features/templates/types';
export type { HeldImp } from '../features/watchdog/types';
export { createAccess } from '../services/access/create-access';
export { createSecretsAndGrants } from '../services/secrets-and-grants/create-secrets-and-grants';
export type { SecretsAndGrantsDeps } from '../services/secrets-and-grants/create-secrets-and-grants';
export { createWakeProxy } from '../services/wake-proxy/create-wake-proxy';

type Tables = Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>;

export type BackupsDeps = Parameters<typeof createBackups>[0];

export type BackupServiceDeps = NonNullable<BackupsDeps['service']>;

export type CheckpointDeps = Omit<Parameters<typeof createCheckpoints>[0], 'pins'>;

export type CommandDeps = Parameters<typeof createCommands>[0];

export type EventAndOperationDeps = Parameters<typeof createEventsAndOperations>[0];

export type ForkDeps = Parameters<typeof createForks>[0];

export type GuestServiceDeps = Parameters<typeof createGuestServices>[0];

export type HostUpkeepDeps = Parameters<typeof createHostUpkeep>[0];

export type ImageBuildDeps = Parameters<typeof createImageBuilds>[0];

export type ImageCalls = Omit<ImagesPartDeps, 'requireLive'>;

export type ImpsAPIDeps = Parameters<typeof createImpsAPI>[0];

export type LeaseDeps = Parameters<typeof createLeases>[0];

export type McpDeps = Parameters<typeof createMcp>[0];

export type OAuthDeps = Parameters<typeof createImpdMcpAuth>[0];

export type TunnelDeps = Parameters<typeof createTunnels>[0];

export type WatchdogDeps = Parameters<typeof createWatchdog>[0];

type SignInDeps = Parameters<typeof createSignIn>[0];

type TemplatesPart = ReturnType<typeof createTemplates>;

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
      | 'events'
      | 'requireOwners'
      | 'transactions'
      | 'files'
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

interface RuntimeWiring extends Pick<ImpsAPIWiring, 'storedImages' | 'networks'> {
  readonly buildUpkeepDeps: (others: readonly Part[]) => HostUpkeepDeps;
  readonly governed: EventAndOperationWiring['governed'] & ImpsAPIWiring['governed'];
  readonly access: SignInAccess & {
    readonly authorizedKeys: AuthorizedKeys;
    readonly tokens: TokenStore;
    readonly revocations: Pick<Revocations, 'readSignal'>;
  };
  readonly imps: EventAndOperationWiring['imps'] &
    ImpsAPIWiring['imps'] &
    Parameters<typeof createAccessProcedures>[0]['imps'];
  readonly views: WiredImpViews;
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly hostId: string;
  readonly fitChecks: { readonly images: CheckFit };
  readonly images: Pick<Part, 'afterImps' | 'loops' | 'listWarnings'>;
  readonly imageCalls: ImageCalls;
  readonly imageBuilds: ImageBuildDeps;
  readonly checkpoints: CheckpointDeps;
  readonly backups: Omit<BackupsDeps, 'requireLive'>;
  readonly mcp: McpDeps;
  readonly forks: ForkDeps;
  readonly templates: TemplatesPart;
}

interface RightsCalls {
  readonly secrets: Parameters<typeof createSecretsAndGrantsPart>[0];
  readonly policy: Parameters<typeof createNetworkPolicyPart>[0];
  readonly broker: Pick<Parameters<typeof createCredentialBrokerPart>[0], 'identity'>;
}

type RuntimeHost = Pick<SshDeps, 'background'> & {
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
  const brokerTables = openBrokerTables(core);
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
    createSecretsAndGrantsPart(
      rights.secrets,
      (message) => new ImpdError('BAD_REQUEST', { message }),
    ),
    createNetworkPolicyPart(rights.policy),
    createCredentialBrokerPart({
      storage: brokerTables,
      identity: rights.broker.identity,
      buildConflictError: (message) => new ImpdError('CONFLICT', { message }),
      readAuditView: (sight, name) => readAuditView(wiring.imps, sight, name),
    }),
  ];

  const wakeProxy = createWakeProxy(core.wakeProxy);
  const sessionTurns = createTurnQueue();

  const programs = createPrograms({
    withSession: sessionTurns.runExclusive,
    readImp: core.imps.readImp,
    logFailure: (imp, stage, error) => {
      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('program {stage} failed: {error}', { stage, error: getErrorMessage(error) });
    },
  });

  const preparedSessions = createPreparedSessions({ ...core, now });

  const setupPrograms = (prepareGuest: BrokerService['prepareGuest'], startTimer: StartTimer) => {
    addBrokerSetUp(programs, { prepareGuest, startTimer });
  };

  if (selection === 'none') {
    const createRuntimeParts: RuntimeParts = (_config, host, wiring, rights) => {
      const others = assembleRights(wiring, rights);

      return [...others, createImpsAPI(wireImpsAPIDeps(core, host.clock, wiring, others))];
    };

    core.checkList();
    core.requireOwners(TABLES_ONLY_OWNERS);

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
      brokerTables,
      moves: null,
      writeImageMetadata,
      wakeProxy,
      setupPrograms,
      openProgram: () => Promise.reject(new Error('This impd has no parts.')),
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
            readServePorts: () => readServePorts(httpsOptions.runCommand),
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
  const checkpointPins = createCheckpointPins({ ...core, store: buildCheckpointStore(core.db) });

  const watchdog =
    core.watchdog === undefined ? null : createWatchdog(wireWatchdogDeps(core, core.watchdog));

  const endedSessions = createEndedSessions({ ...core, revocations, now });

  const idleSleep =
    core.idleSleep === undefined
      ? null
      : createIdleSleep({ ...core.idleSleep, transact: core.transact, imps: core.imps });

  const programAccess = createProgramAccess(core, { programs, preparedSessions, audit, now });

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
    createCommands(createCommandDeps(core, programAccess)),
    createTunnels(createTunnelDeps(core, { audit, now }, core.guestServices.runtime)),
    guestServices,
    createLeases(buildLeaseDeps(core)),
    moves.part,
  ];

  const dataDir = core.dataDir;

  const earlyParts: readonly Part[] = [
    ...[
      'images',
      'dashboard',
      'mcp',
      'secrets-and-grants',
      'credential-broker',
      'forks',
      'templates',
    ].map((name) => ({ name })),
    {
      name: 'checkpoints',
      hooks: createCheckpointRemoval(core),
      readMoveOmission: checkpointPins.readMoveOmission,
    },
    { name: 'network-policy' },
    { name: 'image-builds', beforeImps: () => emptyUploadFolder(core.uploadFolder) },
    { name: 'sign-in', beforeImps: endedSessions.load },
    {
      name: 'backups',
      ...(dataDir !== undefined && {
        beforeImps: () =>
          Promise.try(
            removeRestoreFiles,
            buildBackupPaths(dataDir).restoreDir,
            buildImpdLog('backup'),
          ),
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
    'imps-api': impsFolder,
    ...earlyFolders
  } = folders;

  core.checkList();

  invariant(sshFolder === 'features', 'No feature folder for SSH');
  invariant(eventFolder === 'features', 'No feature folder for Events and operations');
  invariant(upkeepFolder === 'features', 'No feature folder for Host upkeep');
  invariant(impsFolder === 'features', 'No feature folder for the imps API');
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
        cookieNames: { plain: SESSION_COOKIE, secure: SECURE_SESSION_COOKIE },
        transact: core.transact,
        buildBadRequest: (message) => new ImpdError('BAD_REQUEST', { message }),
        log: buildImpdLog('public'),
      }),
      createCheckpoints({ ...wiring.checkpoints, pins: checkpointPins }),
      createBackups({ ...wiring.backups, requireLive }),
      createForks(wiring.forks),
      wiring.templates,
      ...services,
      createSsh({
        ...createSshDeps(core, host, {
          clients: programAccess,
          runtime: core.programRuntime,
          keys: {
            ...wiring.access,
            authorizedKeys: config.sshAuthorizedKeys ? wiring.access.authorizedKeys : null,
            hostId: wiring.hostId,
          },
        }),
        settings: config,
      }),
      ...features,
      createDashboard({ folder: config.dashboardDir, readFile: readDashboardFile }),
      createMcp(wiring.mcp),
    ];

    const parts = [
      ...others,
      createImpsAPI(wireImpsAPIDeps(core, host.clock, wiring, others)),
      createHostUpkeep(wiring.buildUpkeepDeps(others)),
      createEventsAndOperations(wireEventAndOperationDeps(core, host.clock, wiring, others)),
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
    brokerTables,
    moves,
    writeImageMetadata,
    wakeProxy,
    setupPrograms,
    openProgram: programAccess.openProgram,
    audit,
    revocations,
  };
}

export function readHostIdentity(dataDir: string): HostIdentity {
  return readValue(dataDir, { writeFileDurably, writeToDisk });
}
