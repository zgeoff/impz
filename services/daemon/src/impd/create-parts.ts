import { publicParts } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { collectImpFieldPresenters } from '../api/collect-imp-field-presenters';
import { createApp } from '../api/create-app';
import type { PartAccess } from '../api/types';
import type { Config } from '../config';
import { createTurnQueue } from '../core/turns/create-turn-queue';
import { createBackups } from '../features/backups/create-backups';
import { removeRestoreFiles } from '../features/backups/remove-restore-files';
import { checkpointCopies } from '../features/checkpoints/checkpoint-copies';
import { createCheckpointRemoval } from '../features/checkpoints/create-checkpoint-removal';
import { createCheckpoints } from '../features/checkpoints/create-checkpoints';
import type { createCommands } from '../features/commands/create-commands';
import { createCredentialBrokerPart } from '../features/credential-broker/create-credential-broker-part';
import { createDashboard } from '../features/dashboard/create-dashboard';
import { readDashboardFile } from '../features/dashboard/read-dashboard-file';
import { createEventsAndOperations } from '../features/events-and-operations/create-events-and-operations';
import { createForks } from '../features/forks/create-forks';
import type { createGuestServices } from '../features/guest-services/create-guest-services';
import { createHostUpkeep } from '../features/host-upkeep/create-host-upkeep';
import { createImageBuilds } from '../features/image-builds/create-image-builds';
import { emptyUploadFolder } from '../features/image-builds/empty-upload-folder';
import { createImpsAPI } from '../features/imps-api/create-imps-api';
import type { createLeases } from '../features/leases/create-leases';
import { createMcp } from '../features/mcp/create-mcp';
import { createSignIn } from '../features/sign-in/create-sign-in';
import type { createImpdMcpAuth } from '../features/sign-in/oauth/create-impd-mcp-auth';
import { createSsh } from '../features/ssh/create-ssh';
import { createTemplates } from '../features/templates/create-templates';
import type { createTunnels } from '../features/tunnels/create-tunnels';
import type { createWatchdog } from '../features/watchdog/create-watchdog';
import type { ImpQueries } from '../platform/db/open-database';
import type { ImpTransaction } from '../platform/db/with-imp-transaction';
import {
  readDatabaseBytes,
  removePartialCopy,
  writeScrubbedCopy,
} from '../platform/db/write-database-copy';
import { ImpdError } from '../platform/errors/impd-error';
import { SECURE_SESSION_COOKIE, SESSION_COOKIE } from '../platform/http/session-cookie';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { writeFileDurably, writeToDisk } from '../platform/process/write-file-durably';
import { readAuditView } from '../services/access/audit/read-audit-view';
import { requireLiveCredential } from '../services/access/auth/require-live-credential';
import { createAccess } from '../services/access/create-access';
import { createAccessProcedures } from '../services/access/create-access-procedures';
import { readValue } from '../services/host-identity/read-value';
import type { HostIdentity } from '../services/host-identity/read-value';
import { createImagesPart } from '../services/images/create-images-part';
import type { ImagesPartDeps } from '../services/images/create-images-part';
import { createNetworkPolicyPart } from '../services/network-policy/create-network-policy-part';
import { createPreparedSessions } from '../services/programs/create-prepared-sessions';
import { createPrograms } from '../services/programs/create-programs';
import { createSecretsAndGrantsPart } from '../services/secrets-and-grants/create-secrets-and-grants-part';
import { readSecretGeneration } from '../services/secrets-and-grants/storage/read-secret';
import { createWakeProxy } from '../services/wake-proxy/create-wake-proxy';
import { buildUploadsDir } from '../vm/storage/build-imp-paths';
import { buildBackupImps } from './build-backup-imps';
import { buildBackupPorts } from './build-backup-ports';
import { buildBackupStore } from './build-backup-store';
import { buildCheckpointDeps } from './build-checkpoint-deps';
import { buildCheckpointStore, buildCopiedCheckpointStore } from './build-checkpoint-store';
import { buildForkDeps } from './build-fork-deps';
import { buildImpdLog } from './build-impd-log';
import { buildWakeProxyAssembly } from './build-wake-proxy-assembly';
import { createBackupParts } from './create-backup-parts';
import { createFitChecks } from './create-fit-checks';
import { createGrantCopies } from './create-grant-copies';
import { createGuestParts } from './create-guest-parts';
import type { GuestParts } from './create-guest-parts';
import { createHostWork } from './create-host-work';
import { createImageBuildDeps } from './create-image-build-deps';
import { createImageCalls } from './create-image-calls';
import { createMoveClaims } from './create-move-claims';
import { createMoveFileHolds } from './create-move-file-holds';
import { createSshDeps } from './create-ssh-deps';
import { createTailnetAccess } from './create-tailnet-access';
import folders from './generated-parts/folders.json' with { type: 'json' };
import type { ImpdDeps } from './impd-deps';
import { addBrokerSetUp } from './programs/add-broker-set-up';
import { readRestoredImage } from './read-restored-image';
import { requireRegisteredParts } from './require-registered-parts';
import type { Part, PartCore, PartSources, Registered } from './types';
import { wireEventAndOperationDeps } from './wire-event-and-operation-deps';
import { wireHostUpkeepDeps } from './wire-host-upkeep-deps';
import { wireImpViews } from './wire-imp-views';
import { wireImpsAPIDeps } from './wire-imps-api-deps';
import { wireMcpDeps } from './wire-mcp-deps';
import { wireTemplateDeps } from './wire-template-deps';

export { createBackupOperations } from '../features/backups/create-backup-operations';
export type { BackupImp, BackupPorts, DatabaseCopy } from '../features/backups/types';
export type { HeldImp as HeldBackupImp } from '../features/backups/types';
export { createCleanUpOperation } from '../features/host-upkeep/create-clean-up-operation';
export { appendCapturedCheckpoint } from '../features/checkpoints/append-captured-checkpoint';
export { loadOrCreateHostKey } from '../features/moves/trust/load-or-create-host-key';
export type { SessionsDeps } from '../features/sessions/types';
export type { SshDeps } from '../features/ssh/types';
export { startOtlpExport } from '../features/telemetry/start-otlp-export';
export { createTemplateOperation } from '../features/templates/create-template-operation';
export type { TemplateDeps } from '../features/templates/types';
export type { HeldImp } from '../features/watchdog/types';
export { writeImageUse } from '../services/images/storage/write-image-use';
export { createSecretsAndGrants } from '../services/secrets-and-grants/create-secrets-and-grants';
export type { SecretsAndGrantsDeps } from '../services/secrets-and-grants/create-secrets-and-grants';
export { createWakeProxy } from '../services/wake-proxy/create-wake-proxy';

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

const COPIED_CHECKPOINTS = {
  readCopied: (path: 'same' | 'kept', queries: ImpQueries, impID: string) =>
    checkpointCopies.readCopied(path, buildCheckpointStore(queries), impID),
  writeCopied: (
    trx: ImpTransaction,
    impID: string,
    checkpoint: Readonly<{ id: string; label: string | null }>,
    atMs: number,
  ) => checkpointCopies.writeCopied(buildCopiedCheckpointStore(trx), impID, checkpoint, atMs),
};

// Makes every part of impd once, in the order that each one needs those before it
export function createParts(
  config: Config,
  deps: Readonly<ImpdDeps>,
  sources: Readonly<PartSources>,
) {
  const db = deps.db;
  const now = deps.clock.now;
  const core = sources.core;
  const tables = sources.tables;
  const imps = core.imps;
  const access = sources.access;
  const audit = access.audit;
  const storage = sources.storage;
  const saved = sources.saved;
  const images = sources.images.images;
  const firewall = sources.firewall;
  const secrets = firewall.secrets;
  const grantCopies = createGrantCopies(tables, secrets);

  const requireLive: ImagesPartDeps['requireLive'] = (principal, queries = db) =>
    requireLiveCredential(queries, principal, now());

  const partCore: PartCore = {
    ...tables,
    stopping: sources.stopping,
    turns: imps,
    agent: deps.agent,
    programRuntime: {
      openGuest: imps.openGuest,
      withImp: (target, work, options) =>
        imps.withImp(target, work, { ...options, startsGuest: true }),
      findPaths: deps.storage.resolveImpPaths,
    },
  };

  const rights: readonly Registered[] = [
    createAccessProcedures({
      tokens: access.tokens,
      imps,
      audit,
      applyGrants: secrets.applyGrants,
    }),
    createSecretsAndGrantsPart(secrets, (message) => new ImpdError('BAD_REQUEST', { message })),
    createNetworkPolicyPart(firewall.policy),
    createCredentialBrokerPart({
      storage: tables.brokerTables,
      identity: firewall.broker.identity,
      buildConflictError: (message) => new ImpdError('CONFLICT', { message }),
      readAuditView: (sight, name) => readAuditView(imps, sight, name),
    }),
  ];

  const { openGuest, ...proxyDeps } = buildWakeProxyAssembly(config, {
    ...deps,
    peers: sources.peers,

    // An older tailnet node can hold the configured name, so the live name can differ from it.
    readTailnetHost: config.tailscaleEnabled
      ? async () => {
          const status = await sources.readTailscale();

          return status.hostname ?? config.tailscaleHostname;
        }
      : null,
    openGuest: imps.openGuest,
  });

  const readViewImp = async (id: string) => {
    const [imp] = await tables.readViewImps([id]);

    return imp ?? null;
  };

  const wakeProxy = createWakeProxy({
    ...proxyDeps,
    imps: { ...tables.imps, readImp: readViewImp, openGuest },
  });

  const programs = createPrograms({
    withSession: createTurnQueue().runExclusive,
    readImp: tables.imps.readImp,
    logFailure: (imp, stage, error) => {
      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('program {stage} failed: {error}', { stage, error: getErrorMessage(error) });
    },
  });

  const preparedSessions = createPreparedSessions({ ...partCore, now });

  addBrokerSetUp(programs, {
    prepareGuest: firewall.broker.prepareGuest,
    startTimer: deps.clock.schedule,
  });

  const movePorts = {
    moveClaims: createMoveClaims(tables),
    moveFileHolds: createMoveFileHolds(tables),
  };

  // Telemetry reads every part when it exports, and the API answers for every part, so both calls
  // reach what is made after them.
  const guestParts =
    sources.selection === 'none'
      ? null
      : createGuestParts(config, deps, sources, {
          core: partCore,
          wakeProxy,
          programs,
          preparedSessions,
          readViewImp,
          checkpoints: COPIED_CHECKPOINTS,
          movePorts,
          grantCopies,
          listParts: () => parts,
        });

  const shownBy = guestParts === null ? [] : [...guestParts.services, ...guestParts.features];

  const views = wireImpViews(config, deps.clock, {
    imps,
    fieldPresenters: collectImpFieldPresenters(publicParts, shownBy),
    readDiskUsage: storage.diskUsage.read,
  });

  const forkDeps = buildForkDeps(config.memoryForks, tables, {
    db,
    now,
    begin: core.beginner.begin,
    runApart: core.beginner.runApart,
    noteStored: core.beginner.noteStored,
    policies: firewall.policies,
    exposures: tables.exposures,
    files: saved.files,
    hold: saved.forkHold,
    withImp: imps.withImp,
    holdServicePorts: guestParts?.holdServicePorts ?? null,
    captureDisk: core.captures.captureDisk,
    capturePaused: core.captures.capturePaused,
    readCheckpoint: (queries, impID, ref) =>
      checkpointCopies.findCheckpoint(buildCheckpointStore(queries), impID, ref),
    requireCreatable: core.creates.requireCreatable,
    runCreate: core.creates.runCreate,
    grants: grantCopies,
    storage: deps.storage,
  });

  // what the copy of an imp is read and made with, whichever part makes it
  const copyWork = {
    grants: grantCopies,
    checkpoints: COPIED_CHECKPOINTS,
    creates: core.creates,
    captureDisk: core.captures.captureDisk,
    transactions: tables.transactions,
  };

  const backupPorts = buildBackupPorts(config);

  const backupWork = {
    ...backupPorts,
    ...createBackupParts({
      db,
      openDatabase: deps.openDatabase,
      now,
      guestArch: config.guestArch,
      transactions: tables.transactions,
      files: saved.files,
      images: sources.images.imagePublishing,
      secretTables: tables.secretTables,
      accessTables: tables.accessTables,
      tokens: access.tokens,
    }),
    store: buildBackupStore({ db, transactions: tables.transactions }),
    database: {
      readBytes: () => readDatabaseBytes(db),
      writeCopy: (path: string) => writeScrubbedCopy(db, path, now),
      removePartialCopy,
    },
    imps: buildBackupImps({
      ...copyWork,
      db,
      now,
      imps,
      policies: firewall.policies,
      readLeft: tables.exposures.readLeft,
    }),
    readImage: (image: Readonly<{ digest: string; name: string }>) =>
      readRestoredImage(db, image, now()),
    files: saved.files,
    transact: tables.transactions.transact,
    runHold: saved.runHold,
    restoreHold: saved.restoreHold,
    keptHolder: saved.keptHolder,
    storage: deps.storage,
    diskBudget: storage.diskBudget,
    now,
  };

  const hostWork = createHostWork({ ...core, db, core: tables });

  const fitChecks = createFitChecks(config, deps, {
    host: sources.host,
    stored: { images, diskBudget: storage.diskBudget },
    egress: firewall.egress,
    networks: firewall.networks,
  });

  const createImpsPart = (others: readonly Part[]) =>
    createImpsAPI(
      wireImpsAPIDeps(
        partCore,
        deps.clock,
        { governed: core, imps, views, storedImages: images, networks: firewall.networks },
        others,
      ),
    );

  const createEveryPart = (made: GuestParts): readonly Registered[] => {
    const others: readonly Registered[] = [
      ...rights,
      {
        ...sources.images.imagesPart,
        ...createImagesPart({ ...createImageCalls(deps, { images, audit }), requireLive }),
        checkFit: fitChecks.images,
      },
      {
        ...createImageBuilds(
          createImageBuildDeps(config, deps, {
            db,
            images,
            readBuilders: sources.images.readBuilders,
            diskBudget: storage.diskBudget,
            audit,
          }),
        ),
        beforeImps: () => emptyUploadFolder(buildUploadsDir(config.dataDir)),
      },
      {
        ...createSignIn({
          ...access,
          sessions: access.dashboardSessions,
          endedSessions: made.endedSessions,
          cookieNames: { plain: SESSION_COOKIE, secure: SECURE_SESSION_COOKIE },
          transact: tables.transact,
          buildBadRequest: (message) => new ImpdError('BAD_REQUEST', { message }),
          log: buildImpdLog('public'),
        }),
        beforeImps: made.endedSessions.load,
      },
      {
        ...createCheckpoints({
          ...buildCheckpointDeps(config, tables, {
            db,
            now,
            files: saved.files,
            begin: core.beginner.begin,
            withImp: imps.withImp,
            captureDisk: core.captures.captureDisk,
            startRestore: imps.startRestore,
            storage: deps.storage,
            diskBudget: storage.diskBudget,
            runRetention: core.runRetention,
          }),
          pins: made.checkpointPins,
        }),
        hooks: createCheckpointRemoval(tables),
        readMoveOmission: made.checkpointPins.readMoveOmission,
      },
      {
        ...createBackups({
          service:
            config.backup === null
              ? null
              : {
                  ...backupWork,
                  backup: config.backup,
                  runCommand: deps.runCommand,
                },
          requireLive,
          begin: core.beginner.begin,
          runOperation: hostWork.runBackupOperation,
        }),
        beforeImps: () =>
          Promise.try(removeRestoreFiles, backupPorts.paths.restoreDir, backupPorts.buildLog()),
      },
      createForks(forkDeps),
      createTemplates(
        wireTemplateDeps({
          config,
          db,
          imps,
          captureDisk: core.captures.captureDisk,
          begin: core.beginner.begin,
          runOperation: (work, steps) =>
            core.templateOperation.run(
              { ...core.operations, noteStored: core.beginner.noteStored },
              work,
              steps,
            ),
          templateImages: sources.images.templateImages,
          images,
          now,
        }),
      ),
      ...made.services,
      createSsh({
        ...createSshDeps(partCore, deps, {
          clients: made.programAccess,
          runtime: partCore.programRuntime,
          keys: {
            ...access,
            authorizedKeys: config.sshAuthorizedKeys ? access.authorizedKeys : null,
            hostId: sources.self.id,
          },
        }),
        settings: config,
      }),
      ...made.features,
      createDashboard({ folder: config.dashboardDir, readFile: readDashboardFile }),
      createMcp(wireMcpDeps(deps.clock, access.oauth.server?.issuer ?? null, () => api.routes)),
    ];

    const upkeep = wireHostUpkeepDeps(
      config,
      deps,
      {
        host: sources.host,
        storage: { images, diskBudget: storage.diskBudget },
        cleanUp: hostWork.cleanUp,
        imps,
        governed: core,
        fitChecks,
        network: { egress: firewall.egress, readTailscale: sources.readTailscale },
      },
      others,
    );

    const events = wireEventAndOperationDeps(
      partCore,
      deps.clock,
      { governed: core, imps, views },
      others,
    );

    const every = [
      ...others,
      createImpsPart(others),
      createHostUpkeep(upkeep),
      createEventsAndOperations(events),
    ];

    requireRegisteredParts(folders, every);

    return every;
  };

  const parts: readonly Registered[] =
    guestParts === null ? [...rights, createImpsPart(rights)] : createEveryPart(guestParts);

  const apiParts: PartAccess = {
    parts,
    selection: guestParts === null ? 'inner' : 'all',
    readCredential: tables.readCredential,
  };

  const api: ReturnType<typeof createApp> = createApp({
    access: createAccess({
      db,
      sources: {
        tokens: access.tokens,
        waysIn: [access.dashboardSessions.wayIn, access.oauthWayIn],
        now,
        tailnet: createTailnetAccess(config, deps, sources.readTailscale, sources.self.id),
      },
      revocations: access.revocations,
      audit,
      readCredential: tables.readCredential,
      readImp: imps.readImpRecordByRef,
      readSecretGeneration: async (name) => {
        const generation = await readSecretGeneration(tables.secretTables, name);

        return generation ?? null;
      },
      readImage: images.readImage,
    }),
    apiParts,
    clock: deps.clock,
    peers: sources.peers,
    imps,
    storage: deps.storage,
    isReady: sources.isReady,
    now,
    ...(deps.logRpcFailure !== undefined && { logRpcFailure: deps.logRpcFailure }),
  });

  return {
    // those that impd starts and stops: an impd without parts only answers calls
    parts: guestParts === null ? [] : parts,
    apiParts,
    api,
    views,
    wakeProxy,
    copyWork,
    backupWork,
    https: guestParts?.https ?? null,
    activity: guestParts?.activity ?? null,
    idleSleep: guestParts?.idleSleep ?? null,
    watchdog: guestParts?.watchdog ?? null,
    sessions: guestParts?.sessions ?? null,
    moves: guestParts?.moves ?? null,
    openProgram:
      guestParts?.programAccess.openProgram ??
      (() => Promise.reject(new Error('This impd has no parts.'))),
  };
}

export type ImpdParts = ReturnType<typeof createParts>;

export function readHostIdentity(dataDir: string): HostIdentity {
  return readValue(dataDir, { writeFileDurably, writeToDisk });
}
