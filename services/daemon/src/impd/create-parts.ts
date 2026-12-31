import { parseImpRef, publicParts } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { makeImpFieldReader } from '../api/make-imp-field-reader';
import type { RegisteredPart } from '../api/registered-part';
import type { Config } from '../config';
import { makeReadEvents } from '../core/events/make-read-events';
import type { CheckFit } from '../core/fits/types';
import type { openTableCore } from '../core/tables/open-table-core';
import type { Trx } from '../core/tables/types';
import { createTurnQueue } from '../core/turns/create-turn-queue';
import { createCheckpoints } from '../features/checkpoints/create-checkpoints';
import { createCommands } from '../features/commands/create-commands';
import { createDashboard } from '../features/dashboard/create-dashboard';
import { readDashboardFile } from '../features/dashboard/read-dashboard-file';
import { createEventsAndOperations } from '../features/events-and-operations/create-events-and-operations';
import type { EventAndOperationDeps } from '../features/events-and-operations/types';
import { createGuestServices } from '../features/guest-services/create-guest-services';
import { createHostUpkeep } from '../features/host-upkeep/create-host-upkeep';
import { createIdleSleep } from '../features/idle-sleep/create-idle-sleep';
import { createImageBuilds } from '../features/image-builds/create-image-builds';
import { emptyUploadFolder } from '../features/image-builds/empty-upload-folder';
import { createLeases } from '../features/leases/create-leases';
import { createSignIn } from '../features/sign-in/create-sign-in';
import { createEndedSessions } from '../features/sign-in/sessions/create-ended-sessions';
import type { SshSettings } from '../features/ssh/read-ssh-config';
import { wireSsh } from '../features/ssh/wire-ssh';
import { createTelemetry } from '../features/telemetry/create-telemetry';
import { createTunnelAccess } from '../features/tunnels/create-tunnel-access';
import { createTunnels } from '../features/tunnels/create-tunnels';
import type { TunnelImps } from '../features/tunnels/types';
import { createWatchdog } from '../features/watchdog/create-watchdog';
import { readImpById } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import { readImpByRef } from '../platform/db/read-imp-by-ref';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { ImpdError } from '../platform/errors/impd-error';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { StartTimer } from '../platform/process/start-timer';
import type { AuthorizedKeys } from '../platform/ssh/authorized-keys';
import { createApiAudit, toAuditedImp } from '../services/access/audit/api-audit';
import type { ApiAudit } from '../services/access/audit/api-audit';
import { withAuditedImpOpen } from '../services/access/audit/with-audited-imp-open';
import { createLoginKeys } from '../services/access/auth/login-keys';
import { readLivePrincipal } from '../services/access/auth/read-live-principal';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';
import { createRevocations, isCallerLive } from '../services/access/auth/revocations';
import type { Revocations } from '../services/access/auth/revocations';
import type { TokenStore } from '../services/access/auth/token-store';
import { buildNamedAttributes } from '../services/access/build-named-attributes';
import { checkAccess } from '../services/access/check-access';
import { createAccessProcedures } from '../services/access/create-access-procedures';
import { listCallerImps } from '../services/access/list-caller-imps';
import { openAccessTables } from '../services/access/open-access-tables';
import { isHostManager } from '../services/access/principal/is-host-manager';
import { isImpVisible } from '../services/access/principal/is-imp-visible';
import { isOperationVisible } from '../services/access/principal/is-operation-visible';
import { requireAllowed } from '../services/access/principal/require-allowed';
import { toCallerError } from '../services/access/to-caller-error';
import type { ImpLists } from '../services/access/types';
import { createGuestActivity } from '../services/guest-activity/create-guest-activity';
import { GENERATED_TABLES as IMAGE_TABLES } from '../services/images/generated-tables';
import type { Rows as ImageRows } from '../services/images/generated-tables';
import { isBrokerRequired } from '../services/programs/build-broker-env';
import { buildBrokerSetUp } from '../services/programs/build-broker-set-up';
import { createProgramOpener } from '../services/programs/create-program-opener';
import { createPrograms } from '../services/programs/create-programs';
import { createSecretsAndGrantsPart } from '../services/secrets-and-grants/create-secrets-and-grants-part';
import { createTokenSecrets } from '../services/secrets-and-grants/create-token-secrets';
import { openSecretTables } from '../services/secrets-and-grants/storage/open-secret-tables';
import type { SecretsAndGrantsCalls } from '../services/secrets-and-grants/types';
import { createWakeProxy } from '../services/wake-proxy/create-wake-proxy';
import type { ConnectedExecStream } from '../vm/agent-client/exec-stream';
import { sendFilesRemove, sendFilesWrite } from '../vm/agent-client/send-files-write';
import { withConnectFailure } from '../vm/agent-client/with-connect-failure';
import type { ReadBrokerExecEnv } from '../vm/guest-channels/broker-exec-env';
import type { CreateProgramBackend } from '../vm/guest-channels/types';
import { assembleHttps } from './assemble-https';
import { assembleTailnetNames } from './assemble-tailnet-names';
import { wireGuestServiceDeps } from './build-guest-service-calls';
import type { GuestServiceCore } from './build-guest-service-calls';
import { buildLeaseDeps } from './build-lease-deps';
import { assembleSessions } from './create-sessions-link';
import type { SessionsAssembly } from './create-sessions-link';
import { createImpdBackground } from './create-write-work';
import folders from './generated-parts/folders.json' with { type: 'json' };
import type { PART_COLUMNS } from './generated-parts/part-columns';
import { buildProgramDrivers } from './programs/build-program-drivers';
import { pickLegacyStartKind } from './programs/pick-legacy-start-kind';
import type { ProgramBindings } from './programs/types';
import { withProgramOverrides } from './programs/with-program-overrides';
import { requireRegisteredParts } from './require-registered-parts';
import { toLifeEvent } from './to-life-event';
import { tunnelChannels } from './tunnel-channels';
import type { CommandDrivers, GuestAssemblies, HttpsAssembly, Part, PartTurns } from './types';

export { createMcpEndpoint } from '../features/mcp/create-mcp-endpoint';
export { createTrustBundle } from '../features/moves/trust/create-trust-bundle';
export type { TrustBundle } from '../features/moves/trust/create-trust-bundle';
export { loadOrCreateHostKey } from '../features/moves/trust/load-or-create-host-key';
export { startImpTelemetry } from '../features/telemetry/start-imp-telemetry';
export { startOtlpExport } from '../features/telemetry/start-otlp-export';
export { createTemplateOperation } from '../features/templates/create-template-operation';
export { createTemplates } from '../features/templates/create-templates';
export type { TemplateDeps } from '../features/templates/types';
export type { TunnelImps } from '../features/tunnels/types';
export { createAccess } from '../services/access/create-access';
export { readValue as readHostIdentity } from '../services/host-identity/read-value';
export { createSecretsAndGrants } from '../services/secrets-and-grants/create-secrets-and-grants';
export type { SecretsAndGrantsDeps } from '../services/secrets-and-grants/create-secrets-and-grants';
export { createWakeProxy } from '../services/wake-proxy/create-wake-proxy';

type Tables = Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>;

export type CheckpointDeps = Parameters<typeof createCheckpoints>[0];

export type GuestServiceDeps = Parameters<typeof createGuestServices>[0];

export type HostUpkeepDeps = Parameters<typeof createHostUpkeep>[0];

export type ImageBuildDeps = Parameters<typeof createImageBuilds>[0];

export type LeaseDeps = Parameters<typeof createLeases>[0];

type SignInDeps = Parameters<typeof createSignIn>[0];

// what the composition root makes for sign-in before it builds access
export interface SignInAccess {
  readonly oauth: SignInDeps['oauth'];
  readonly dashboardSessions: SignInDeps['sessions'];
}

export type GuestServiceDrivers = Pick<
  GuestServiceDeps,
  'runtime' | 'readLegacyServices' | 'clock'
>;

interface PartCore
  extends
    CommandDrivers,
    GuestAssemblies,
    GuestServiceCore,
    Pick<Tables, 'openClaims' | 'appendChange' | 'requireOwners' | 'transactions'> {
  readonly checkList: () => void;
  readonly wakeProxy: Parameters<typeof createWakeProxy>[0];

  // null while impd exports no telemetry
  readonly flushSpans: (() => Promise<void>) | null;
  readonly turns: PartTurns;
  readonly guestServices: GuestServiceDrivers;
  readonly tunnelImps: TunnelImps;

  // where build contexts wait; undefined where nothing builds
  readonly uploadFolder?: string | undefined;
}

type WriteImageMetadata = (trx: Trx, row: ImageRows['own']['image_file_metadata']) => Promise<void>;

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
  readonly imageBuilds: ImageBuildDeps;
  readonly checkpoints: CheckpointDeps;
}

type RuntimeHost = Pick<Parameters<typeof wireSsh>[1], 'background'> & {
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
};

type SshConfig = SshSettings & Pick<Config, 'dataDir'>;

type RuntimeParts = (
  config: SshConfig & Pick<Config, 'dashboardDir'>,
  host: RuntimeHost,
  wiring: RuntimeWiring,
  secrets: SecretsAndGrantsCalls,
) => readonly Part[];

export function createParts(
  core: PartCore,
  selection?: 'none',
  httpsOptions?: HttpsAssembly,
  sessionOptions?: SessionsAssembly,
) {
  const secretTables = openSecretTables(core);
  const access = openAccessTables({ ...core, ...createTokenSecrets(secretTables) });
  const imageTables = core.openTables<ImageRows>(IMAGE_TABLES);

  const writeImageMetadata: WriteImageMetadata = (trx, row) =>
    imageTables.insert(trx, 'image_file_metadata', row);

  const revocations = createRevocations();
  const now = core.now ?? core.db.log.now;

  const audit =
    core.createAudit?.(access) ??
    createApiAudit({
      db: access,
      now,
      background: createImpdBackground(),
      readErrorCode: (error) =>
        error instanceof ImpdError ? String(error.code) : 'INTERNAL_SERVER_ERROR',
    });

  const assembleRights = (wiring: RuntimeWiring, secrets: SecretsAndGrantsCalls) => [
    createAccessProcedures({
      tokens: wiring.access.tokens,
      imps: wiring.imps,
      audit,
      applyGrants: secrets.applyGrants,
    }),
    createSecretsAndGrantsPart(secrets),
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

  const wirePrograms = (
    readExecEnv: ReadBrokerExecEnv,
    startTimer: StartTimer,
  ): ProgramBindings => ({
    createPrograms: wireProgramBackend(core.db, programs, readExecEnv, startTimer),
  });

  if (selection === 'none') {
    const createRuntimeParts: RuntimeParts = (_config, _host, wiring, grants) =>
      assembleRights(wiring, grants);

    core.checkList();
    core.requireOwners(new Set(['access', 'images', 'secrets-and-grants']));

    return {
      earlyParts: [],
      holdServicePorts: null,
      createRuntimeParts,
      https: null,
      tailnetNames: null,
      activity: null,
      idleSleep: null,
      watchdog: null,
      sessions: null,
      access,
      secretTables,
      writeImageMetadata,
      wakeProxy,
      wirePrograms,
      audit,
      revocations,
    };
  }

  const activity = createGuestActivity();
  const https = httpsOptions?.config.https ? assembleHttps(core.db, httpsOptions, wakeProxy) : null;
  const tailnetNames = assembleTailnetNames(core, wakeProxy);
  const sessions = assembleSessions(core, now, sessionOptions);
  const guestServices = createGuestServices(wireGuestServiceDeps(core, core.guestServices));
  const watchdog = core.watchdog === undefined ? null : createWatchdog(core.watchdog);
  const endedSessions = createEndedSessions({ ...core, revocations, now });

  const idleSleep =
    core.idleSleep === undefined
      ? null
      : createIdleSleep({ ...core.idleSleep, transact: core.transact, imps: core.imps });

  programs.onSessionOpened(sessions.observeOpened);

  const services: readonly RegisteredPart<typeof publicParts, Part>[] = [
    activity,
    programs,
    wakeProxy,
    { name: 'network-policy' },
  ];

  const features: readonly RegisteredPart<typeof publicParts, Part>[] = [
    https ?? { name: 'https', readHostInfo: () => Promise.resolve(null) },
    tailnetNames ?? {
      name: 'tailnet-names',
      hostSection: 'tailnetNames',
      readHostInfo: () => Promise.resolve(null),
    },
    watchdog ?? { name: 'watchdog' },
    idleSleep ?? { name: 'idle-sleep' },
    createTelemetry({
      flushSpans: core.flushSpans,
      events: {
        read: makeReadEvents(core.transactions, toLifeEvent),
        follow: (listener) =>
          core.db.log.subscribe(() => {
            listener();
          }),
      },
      openTables: core.openTables,
      transact: core.transact,
      logFailure: (error) => {
        getImpdLogger('events').warning('the telemetry export failed: {error}', {
          error: getErrorMessage(error),
        });
      },
    }),
    sessions,
    createCommands({
      openProgram: withProgramOverrides(
        wireProgramOpener(core.db, programs, core.programRuntime),
        core.agent,
      ),
      access: { checkAccess, isHostManager, toCallerError },
      isLive: (principal) => isCallerLive(revocations, principal),
      canExec: (caller, imp, nowMs) => isImpVisible(caller, toImpAttributes(imp), 'exec', nowMs),
      files: {
        sendToAgent: core.sendToAgent,
        writeFile: sendFilesWrite,
        removeFile: sendFilesRemove,
      },
      imps: {
        readImpRecord: (reference) => {
          const ref = parseImpRef(reference);

          return ref === null ? Promise.resolve(undefined) : readImpByRef(core.db, ref);
        },
        events: core.db.log,
      },
      tokens: { readByID: (_id, principal) => readLivePrincipal(core.db, principal, now()) },
      requireLive: async (principal) => {
        await requireLiveCredential(core.db, principal, now());
      },
      revocations,
      audit,
      recordOpen: withAuditedImpOpen,
      now,
    }),
    createTunnels(
      tunnelChannels,
      createTunnelAccess({
        imps: core.tunnelImps,
        buildNamedAttributes,
        isImpVisible,
        toAuditedImp,
        withAuditedImpOpen,
        audit,
        now,
      }),
    ),
    guestServices,
    createLeases(buildLeaseDeps(core)),
  ];

  const earlyParts: readonly Part[] = [
    ...['images', 'dashboard', 'mcp', 'secrets-and-grants', 'checkpoints'].map((name) => ({
      name,
    })),
    { name: 'image-builds', beforeImps: () => emptyUploadFolder(core.uploadFolder) },
    { name: 'sign-in', beforeImps: endedSessions.load },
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

  const createRuntimeParts: RuntimeParts = (config, host, wiring, grants) => {
    const others: readonly RegisteredPart<typeof publicParts, Part>[] = [
      ...assembleRights(wiring, grants),
      { ...wiring.images, name: 'images', checkFit: wiring.fitChecks.images },
      createImageBuilds(wiring.imageBuilds),
      createSignIn({
        ...wiring.access,
        sessions: wiring.access.dashboardSessions,
        endedSessions,
        transact: core.transact,
      }),
      createCheckpoints(wiring.checkpoints),
      ...services,
      assembleSsh(config, host, wiring),
      ...features,
      createDashboard({ folder: config.dashboardDir, readFile: readDashboardFile }),
      { name: 'mcp' },
    ];

    const parts = [
      ...others,
      createHostUpkeep(wiring.buildUpkeepDeps(others)),
      assembleEventsAndOperations(core.db, host.clock, wiring, others),
    ];

    requireRegisteredParts(folders, parts);

    return parts;
  };

  return {
    earlyParts,
    holdServicePorts: guestServices.holdServicePorts,
    createRuntimeParts,
    https,
    tailnetNames,
    activity,
    idleSleep,
    watchdog,
    sessions,
    access,
    secretTables,
    writeImageMetadata,
    wakeProxy,
    wirePrograms,
    audit,
    revocations,
  };
}

type Programs = ReturnType<typeof createPrograms<ImpRecord, ConnectedExecStream>>;

function wireProgramBackend(
  db: ImpDatabase,
  programs: Programs,
  readExecEnv: ReadBrokerExecEnv,
  startTimer: StartTimer,
): CreateProgramBackend {
  return (runtime) => {
    const setUp = buildBrokerSetUp((imp, signal) =>
      withConnectFailure({ imp: imp.name, op: 'exec' }, () =>
        readExecEnv(imp, runtime.dial(imp), signal),
      ),
    );

    programs.addSetUp({ ...setUp, startTimer });

    const openProgram = wireProgramOpener(db, programs, runtime);

    return {
      openExec: (name, request, feature, target) =>
        openProgram({
          target: target ?? { kind: 'name', name },
          start: { kind: pickLegacyStartKind(request), request, feature },
          wakes: true,
          needsSetUp: isBrokerRequired(request.require),
        }),
      openAttach: (name, request, target) =>
        openProgram({
          target: target ?? { kind: 'name', name },
          start: { kind: 'attach', request },
          wakes: request.wake ?? true,
          needsSetUp: isBrokerRequired(request.require),
        }),
    };
  };
}

function wireProgramOpener(
  db: ImpDatabase,
  programs: Pick<Programs, 'openProgram'>,
  runtime: Parameters<typeof createProgramOpener>[0]['runtime'],
) {
  const drivers = buildProgramDrivers(db);

  return createProgramOpener({ ...drivers, runtime, open: programs.openProgram });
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
      canExec: (principal, imp, nowMs) =>
        isImpVisible(principal, toImpAttributes(imp), 'exec', nowMs),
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
