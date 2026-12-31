import { parseImpRef, publicParts } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { makeImpFieldReader } from '../api/make-imp-field-reader';
import type { RegisteredPart } from '../api/registered-part';
import type { Config } from '../config';
import { buildClaimToken } from '../core/claims/build-claim-token';
import type { CheckFit } from '../core/fits/types';
import { isForcedStopWrite } from '../core/life/stop/with-forced-stop-rows';
import type { openTableCore } from '../core/tables/open-table-core';
import { buildRefused, isRefused } from '../core/tables/refused';
import type { Trx } from '../core/tables/types';
import { createTurnQueue } from '../core/turns/create-turn-queue';
import { toHeldRecord } from '../core/turns/to-held-record';
import type { HeldRecord } from '../core/turns/types';
import { createCommands } from '../features/commands/create-commands';
import { createEventsAndOperations } from '../features/events-and-operations/create-events-and-operations';
import type { EventAndOperationDeps } from '../features/events-and-operations/types';
import { createGuestServices } from '../features/guest-services/create-guest-services';
import { createHostUpkeep } from '../features/host-upkeep/create-host-upkeep';
import { requireHttpsLabel } from '../features/https/require-https-label';
import { wireHttpsService } from '../features/https/wire-https-service';
import { createIdleSleep } from '../features/idle-sleep/create-idle-sleep';
import { createLeases } from '../features/leases/create-leases';
import type { SshSettings } from '../features/ssh/read-ssh-config';
import { wireSsh } from '../features/ssh/wire-ssh';
import { createTunnelAccess } from '../features/tunnels/create-tunnel-access';
import { createTunnels } from '../features/tunnels/create-tunnels';
import type { TunnelImps } from '../features/tunnels/types';
import { readServePorts } from '../host-net/net/read-serve-ports';
import { listImps, readImpById } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import { readImpByRef } from '../platform/db/read-imp-by-ref';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import { removeTokenGrants } from '../platform/db/remove-token-grants';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { toClaimKey } from '../platform/db/to-imp-claim';
import { toLegacyPrincipal } from '../platform/db/to-legacy-principal';
import { toPrincipalSub } from '../platform/db/to-principal-id';
import { publishJoined } from '../platform/db/with-imp-transaction';
import { ImpdError } from '../platform/errors/impd-error';
import { createPublicScope } from '../platform/http/proxy/build-credential-hash';
import { createPublicLimits } from '../platform/http/proxy/public-limits';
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
import { createWakeProxy } from '../services/wake-proxy/create-wake-proxy';
import type { ConnectedExecStream } from '../vm/agent-client/exec-stream';
import { sendFilesRemove, sendFilesWrite } from '../vm/agent-client/send-files-write';
import { withConnectFailure } from '../vm/agent-client/with-connect-failure';
import type { ReadBrokerExecEnv } from '../vm/guest-channels/broker-exec-env';
import type { CreateProgramBackend } from '../vm/guest-channels/types';
import { wireGuestServiceDeps } from './build-guest-service-calls';
import type { GuestServiceCore } from './build-guest-service-calls';
import { createHttpsDatabaseBindings } from './create-https-database-bindings';
import { assembleSessions } from './create-sessions-link';
import type { SessionsAssembly } from './create-sessions-link';
import { createImpdBackground } from './create-write-work';
import folders from './generated-parts/folders.json' with { type: 'json' };
import type { PART_COLUMNS } from './generated-parts/part-columns';
import { buildProgramDrivers } from './programs/build-program-drivers';
import { pickLegacyStartKind } from './programs/pick-legacy-start-kind';
import { withProgramOverrides } from './programs/with-program-overrides';
import { requireRegisteredParts } from './require-registered-parts';
import { tunnelChannels } from './tunnel-channels';
import type { CommandDrivers, HttpsAssembly, IdleSleepAssembly, Part } from './types';

export { createTrustBundle } from '../features/moves/trust/create-trust-bundle';
export type { TrustBundle } from '../features/moves/trust/create-trust-bundle';
export { loadOrCreateHostKey } from '../features/moves/trust/load-or-create-host-key';
export type { TunnelImps } from '../features/tunnels/types';
export { createAccess } from '../services/access/create-access';
export { readValue as readHostIdentity } from '../services/host-identity/read-value';
export { createWakeProxy } from '../services/wake-proxy/create-wake-proxy';
export type { CommandDrivers } from './types';

type Tables = Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>;

export type GuestServiceDeps = Parameters<typeof createGuestServices>[0];

export type HostUpkeepDeps = Parameters<typeof createHostUpkeep>[0];

export interface PartTurns {
  readonly withImp: <T>(target: ImpTarget, work: (held: HeldRecord) => Promise<T>) => Promise<T>;
  readonly requireRunningImp: (imp: HeldRecord) => Promise<HeldRecord>;
}

export type GuestServiceDrivers = Pick<
  GuestServiceDeps,
  'runtime' | 'readLegacyServices' | 'clock'
>;

interface PartCore
  extends
    CommandDrivers,
    GuestServiceCore,
    Pick<Tables, 'openClaims' | 'appendChange' | 'requireOwners'> {
  readonly checkList: () => void;
  readonly turns: PartTurns;
  readonly guestServices: GuestServiceDrivers;
  readonly tunnelImps: TunnelImps;

  // undefined where nothing runs a guest, so nothing is put to sleep
  readonly idleSleep: IdleSleepAssembly | undefined;
}

interface ProgramBindings {
  readonly createPrograms: CreateProgramBackend;
  readonly readExecEnv: ReadBrokerExecEnv;
}

type WriteImageMetadata = (trx: Trx, row: ImageRows['own']['image_file_metadata']) => Promise<void>;

interface RuntimeWiring {
  readonly buildUpkeepDeps: (others: readonly Part[]) => HostUpkeepDeps;
  readonly governed: Pick<EventAndOperationDeps, 'operations'>;
  readonly access: {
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
}

type RuntimeParts = (
  ...args: [...Parameters<typeof assembleSsh>, applyGrants: () => Promise<void>]
) => readonly Part[];

export function createParts(
  core: PartCore,
  selection?: 'none',
  httpsOptions?: HttpsAssembly,
  sessionOptions?: SessionsAssembly,
) {
  const access = openAccessTables({
    ...core,
    dropGrants: (trx, ids, names) => removeTokenGrants(core.readLegacyQueries(trx), ids, names),
  });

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

  const assembleAccess = (wiring: RuntimeWiring, applyGrants: () => Promise<void>) =>
    createAccessProcedures({ tokens: wiring.access.tokens, imps: wiring.imps, audit, applyGrants });

  const wakeProxy = httpsOptions?.wakeRequests ?? createWakeProxy();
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
    readExecEnv,
  });

  if (selection === 'none') {
    const createRuntimeParts: RuntimeParts = (_config, _host, wiring, applyGrants) => [
      assembleAccess(wiring, applyGrants),
    ];

    core.checkList();
    core.requireOwners(new Set(['access', 'images']));

    return {
      earlyParts: [],
      holdServicePorts: null,
      createRuntimeParts,
      https: null,
      activity: null,
      idleSleep: null,
      sessions: null,
      access,
      writeImageMetadata,
      wakeProxy,
      wirePrograms,
      audit,
      revocations,
    };
  }

  const activity = createGuestActivity();
  const https = httpsOptions?.config.https ? assembleHttps(core.db, httpsOptions) : null;
  const sessions = assembleSessions(core, now, sessionOptions);
  const guestServices = createGuestServices(wireGuestServiceDeps(core, core.guestServices));

  const idleSleep =
    core.idleSleep === undefined
      ? null
      : createIdleSleep({ ...core.idleSleep, transact: core.transact, imps: core.imps });

  programs.onSessionOpened(sessions.observeOpened);

  const services: readonly RegisteredPart<typeof publicParts, Part>[] = [
    activity,
    programs,
    wakeProxy,
  ];

  const features: readonly RegisteredPart<typeof publicParts, Part>[] = [
    https ?? { name: 'https', readHostInfo: () => Promise.resolve(null) },
    idleSleep ?? { name: 'idle-sleep' },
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
    createLeases({
      openTables: core.openTables,
      writeImp: core.imps.writeImp,
      transact: core.transact,
      transactForcedStop: (id, joined, work) => {
        invariant(isForcedStopWrite(joined, id), 'Lease cleanup requires this imp’s forced stop.');

        return core.transact(async (trx, atMs) => {
          const current = await core.imps.readImp(id, trx);

          const claim = toClaimKey(current?.claim);
          const token = claim === null ? {} : { token: buildClaimToken(claim.feature, claim.key) };

          const imp = await core.imps.writeImp(trx, { id, by: 'impd', ...token }, {});

          return isRefused(imp) ? imp : work(trx, atMs, imp);
        }, joined);
      },
      appendChange: core.appendChange,
      nowMs: core.db.log.now,
      toPrincipalSub,
      toLegacyPrincipal,
      listImps: async () => {
        const imps = await listImps(core.db);

        return imps.map((row) => ({
          id: row.id,
          name: row.name,
          owner: row.owner,
          labels: row.labels,
          project: row.project,
          isHidden: row.claim?.isHidden === true,
        }));
      },
      withImp: async (id, work) => {
        const imp = await readImpById(core.db, id);

        if (!imp) {
          return buildRefused('NOT_FOUND', 'The imp no longer exists.');
        }

        return core.turns.withImp({ kind: 'resolved', imp }, (held) =>
          work(async () => {
            const updated = await readImpById(core.db, id);

            invariant(updated, 'The imp disappeared during its turn.');

            await core.turns.requireRunningImp(toHeldRecord(held, updated));
          }),
        );
      },
      logInfo: (name, message, fields, joined) => {
        const publish = () => {
          getImpdLogger('imps').with({ imp: name }).info(message, fields);
        };

        if (joined === undefined) {
          publish();
        } else {
          publishJoined(joined, publish);
        }
      },
    }),
  ];

  const earlyParts: readonly Part[] = [{ name: 'images' }, ...services, ...features];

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

  const createRuntimeParts: RuntimeParts = (config, host, wiring, applyGrants) => {
    const others: readonly RegisteredPart<typeof publicParts, Part>[] = [
      assembleAccess(wiring, applyGrants),
      { ...wiring.images, name: 'images', checkFit: wiring.fitChecks.images },
      ...services,
      assembleSsh(config, host, wiring),
      ...features,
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
    activity,
    idleSleep,
    sessions,
    access,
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
          start: {
            kind: pickLegacyStartKind(request),
            request,
            feature,
          },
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

type RuntimeHost = Pick<Parameters<typeof wireSsh>[1], 'background'> & {
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
};

type SshConfig = SshSettings & Pick<Config, 'dataDir'>;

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

function assembleHttps(db: ImpDatabase, options: HttpsAssembly) {
  const config = options.config.https;

  invariant(config, 'HTTPS requires a domain');

  const proxy = options.proxy;
  const records = createHttpsDatabaseBindings(db);

  const service = wireHttpsService({
    ...options,
    config,
    dataDir: options.config.dataDir,
    readTailscale: options.config.tailscaleEnabled ? options.readTailscale : null,
    proxy,
    readServePorts: () => readServePorts(options.runCommand),
    ...(options.tickerTimer !== undefined && { timer: options.tickerTimer }),
    publicScope: createPublicScope(
      (label) => proxy.findLabel(label, 'public'),
      createPublicLimits(options.clock.now),
    ),
    listPublicImps: records.listPublicImps,
    followPublicRemoval: records.followPublicRemoval,
  });

  return {
    ...service,
    afterImps: () => requireHttpsLabel(config, records),
  };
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
    clock,
    db,
    now,
    listCallerImps: (caller) => listCallerImps(wiring.imps, caller),
    readEventViews: (listed) =>
      readFields === null ? Promise.resolve(listed) : readFields(listed, [], null),
  });
}
