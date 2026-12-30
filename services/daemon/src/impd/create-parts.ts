import { parseImpRef, publicParts } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { makeImpFieldReader } from '../api/make-imp-field-reader';
import type { RegisteredPart } from '../api/registered-part';
import type { Config } from '../config';
import { buildClaimToken } from '../core/claims/build-claim-token';
import { isForcedStopWrite } from '../core/life/stop/with-forced-stop-rows';
import type { openTableCore } from '../core/tables/open-table-core';
import { buildRefused, isRefused } from '../core/tables/refused';
import type { Trx } from '../core/tables/types';
import { createTurnQueue } from '../core/turns/create-turn-queue';
import { toHeldRecord } from '../core/turns/to-held-record';
import type { HeldRecord } from '../core/turns/types';
import { createCommands } from '../features/commands/create-commands';
import { createEventsAndOperations } from '../features/events-and-operations/create-events-and-operations';
import type { EventAndOperationDeps } from '../features/events-and-operations/create-events-and-operations';
import { createGuestServices } from '../features/guest-services/create-guest-services';
import { requireHttpsLabel } from '../features/https/require-https-label';
import { wireHttpsService } from '../features/https/wire-https-service';
import { createLeases } from '../features/leases/create-leases';
import type { SshSettings } from '../features/ssh/read-ssh-config';
import { wireSsh } from '../features/ssh/wire-ssh';
import { createTunnelAccess } from '../features/tunnels/create-tunnel-access';
import { createTunnels } from '../features/tunnels/create-tunnels';
import type { TunnelImps } from '../features/tunnels/types';
import { readServePorts } from '../host-net/net/read-serve-ports';
import type { TailscaleStatus } from '../host-net/net/tailscale-status';
import { listImps, readImpById } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import { readImpByRef } from '../platform/db/read-imp-by-ref';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import { removeTokenGrants } from '../platform/db/remove-token-grants';
import { requireLiveCaller } from '../platform/db/require-live-caller';
import { requireLiveCredential } from '../platform/db/require-live-credential';
import { toImpAttributes } from '../platform/db/to-imp-attributes';
import { readStoredClaimKey } from '../platform/db/to-imp-claim';
import { toLegacyPrincipal } from '../platform/db/to-legacy-principal';
import { toPrincipalSub } from '../platform/db/to-principal-id';
import { publishJoined } from '../platform/db/with-imp-transaction';
import { ImpdError, isImpdError } from '../platform/errors/impd-error';
import { createPublicScope } from '../platform/http/proxy/build-credential-hash';
import { createPublicLimits } from '../platform/http/proxy/public-limits';
import type { ProxyIngress } from '../platform/http/proxy/types';
import type { CommandRunner } from '../platform/process/command-runner';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { StartTimer } from '../platform/process/start-timer';
import type { TickerTimer } from '../platform/process/ticker';
import type { AuthorizedKeys } from '../platform/ssh/authorized-keys';
import { createApiAudit, toAuditedImp } from '../services/access/audit/api-audit';
import type { ApiAudit } from '../services/access/audit/api-audit';
import { withAuditedImpOpen } from '../services/access/audit/with-audited-imp-open';
import { createLoginKeys } from '../services/access/auth/login-keys';
import { createRevocations, isCallerLive } from '../services/access/auth/revocations';
import type { Revocations } from '../services/access/auth/revocations';
import type { TokenStore } from '../services/access/auth/token-store';
import { buildNamedAttributes } from '../services/access/build-named-attributes';
import { checkAccess } from '../services/access/check-access';
import { listCallerImps } from '../services/access/list-caller-imps';
import type { ImpLists } from '../services/access/list-caller-imps';
import { openAccessTables } from '../services/access/open-access-tables';
import { isHostManager } from '../services/access/principal/is-host-manager';
import { isImpVisible } from '../services/access/principal/is-imp-visible';
import { requireImpChange } from '../services/access/principal/require-imp-change';
import { toCallerError } from '../services/access/to-caller-error';
import { createGuestActivity } from '../services/guest-activity/create-guest-activity';
import { GENERATED_TABLES as IMAGE_TABLES } from '../services/images/generated-tables';
import type { Rows as ImageRows } from '../services/images/generated-tables';
import { isBrokerRequired } from '../services/programs/build-broker-env';
import { buildBrokerSetUp } from '../services/programs/build-broker-set-up';
import { createProgramOpener } from '../services/programs/create-program-opener';
import { createPrograms } from '../services/programs/create-programs';
import { createWakeProxy } from '../services/wake-proxy/create-wake-proxy';
import type { AgentExecRequest, ConnectedExecStream } from '../vm/agent-client/exec-stream';
import { sendFilesRemove, sendFilesWrite } from '../vm/agent-client/send-files-write';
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
import { withProgramOverrides } from './programs/with-program-overrides';
import { requireRegisteredParts } from './require-registered-parts';
import { tunnelChannels } from './tunnel-channels';
import type { CommandDrivers, Part } from './types';

export { createTrustBundle } from '../features/moves/trust/create-trust-bundle';
export type { TrustBundle } from '../features/moves/trust/create-trust-bundle';
export { loadOrCreateHostKey } from '../features/moves/trust/load-or-create-host-key';
export type { TunnelImps } from '../features/tunnels/types';
export { readValue as readHostIdentity } from '../services/host-identity/read-value';
export { createWakeProxy } from '../services/wake-proxy/create-wake-proxy';
export type { CommandDrivers } from './types';

type Tables = Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>;

export type GuestServiceDeps = Parameters<typeof createGuestServices>[0];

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
}

interface ProgramBindings {
  readonly createPrograms: CreateProgramBackend;
  readonly readExecEnv: ReadBrokerExecEnv;
}

export interface HttpsAssembly {
  readonly config: Pick<Config, 'https' | 'dataDir' | 'tailscaleEnabled'>;
  readonly readTailscale: () => Promise<TailscaleStatus>;
  readonly clock: Pick<Clock, 'now' | 'sleep'>;
  readonly fetch: typeof fetch;
  readonly runCommand: CommandRunner;
  readonly tickerTimer?: TickerTimer;
  readonly proxy: ProxyIngress;
  readonly wakeRequests: ReturnType<typeof createWakeProxy>;
}

type WriteImageMetadata = (trx: Trx, row: ImageRows['own']['image_file_metadata']) => Promise<void>;

interface EventsAssembly extends Pick<EventAndOperationDeps, 'operations'> {
  readonly imps: EventAndOperationDeps['imps'] & ImpLists;
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
}

type RuntimeParts = (
  events: EventsAssembly,
  ...ssh: Parameters<typeof assembleSsh>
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
    const createRuntimeParts: RuntimeParts = listNoRuntimeParts;

    core.checkList();
    core.requireOwners(new Set(['access', 'images']));

    return {
      earlyParts: [],
      holdServicePorts: null,
      createRuntimeParts,
      https: null,
      activity: null,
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

  programs.onSessionOpened(sessions.observeOpened);

  const services: readonly RegisteredPart<typeof publicParts, Part>[] = [
    { name: 'access' },
    { name: 'images' },
    activity,
    programs,
    wakeProxy,
  ];

  const features: readonly RegisteredPart<typeof publicParts, Part>[] = [
    https ?? { name: 'https', readHostInfo: () => Promise.resolve(null) },
    sessions,
    createCommands({
      openProgram: withProgramOverrides(
        createProgramOpener({
          db: core.db,
          runtime: core.programRuntime,
          open: programs.openProgram,
        }),
        core.agent,
      ),
      access: { checkAccess, isHostManager, toCallerError },
      isLive: (principal) => isCallerLive(revocations, principal),
      canExec: (caller, imp, nowMs) => isImpVisible(caller, toImpAttributes(imp), 'exec', nowMs),
      checkFileAccess: (live, imp, reference) => {
        requireImpChange(live, {
          reference,
          current: toImpAttributes(imp),
          becomes: null,
          scope: 'exec',
        });
      },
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
      tokens: {
        readByID: async (_id, principal) => {
          const current = await toSettledResult(requireLiveCredential(core.db, principal, now()));

          if (current.status === 'fulfilled') {
            return current.value.principal;
          }

          if (
            isImpdError(current.reason, 'UNAUTHORIZED') ||
            isImpdError(current.reason, 'FORBIDDEN')
          ) {
            return null;
          }

          throw current.reason;
        },
      },
      requireLive: (principal) => requireLiveCaller(core.db, principal, now()),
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

          const claim = readStoredClaimKey(current?.claim);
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
          isHidden:
            row.claim?.isHidden === true ||
            row.moveState === 'receiving' ||
            row.moveState === 'moved',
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

  const earlyParts = [...services, ...features];
  const { ssh: sshFolder, 'events-and-operations': eventFolder, ...earlyFolders } = folders;

  core.checkList();

  invariant(sshFolder === 'features', 'No feature folder for SSH');
  invariant(eventFolder === 'features', 'No feature folder for Events and operations');

  core.requireOwners(requireRegisteredParts(earlyFolders, earlyParts));

  const createRuntimeParts: RuntimeParts = (events, ...ssh) => {
    const others = [...services, assembleSsh(...ssh), ...features];

    const parts: readonly RegisteredPart<typeof publicParts, Part>[] = [
      ...others,
      assembleEventsAndOperations(core.db, events, others),
    ];

    requireRegisteredParts(folders, parts);

    return parts;
  };

  return {
    earlyParts,
    holdServicePorts: guestServices.holdServicePorts,
    https,
    activity,
    sessions,
    access,
    writeImageMetadata,
    wakeProxy,
    wirePrograms,
    audit,
    revocations,
    createRuntimeParts,
  };
}

function wireProgramBackend(
  db: ImpDatabase,
  programs: ReturnType<typeof createPrograms<ImpRecord, ConnectedExecStream>>,
  readExecEnv: ReadBrokerExecEnv,
  startTimer: StartTimer,
): CreateProgramBackend {
  return (runtime) => {
    programs.addSetUp({ ...buildBrokerSetUp(runtime, readExecEnv), startTimer });

    const openProgram = createProgramOpener({ db, runtime, open: programs.openProgram });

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

function pickLegacyStartKind(request: AgentExecRequest) {
  if (request.outer === true) {
    return 'agent';
  }

  return request.session === undefined ? 'program' : 'session';
}

interface SshWiring {
  readonly access: {
    readonly authorizedKeys: AuthorizedKeys;
    readonly tokens: Pick<TokenStore, 'findSshKey'>;
    readonly revocations: Pick<Revocations, 'readSignal'>;
  };
  readonly imps: Parameters<typeof wireSsh>[1]['imps'];
  readonly audit: Pick<ApiAudit, 'record'>;
  readonly hostId: string;
}

type SshHost = Pick<Parameters<typeof wireSsh>[1], 'background'> & {
  readonly clock: Pick<Clock, 'now'>;
};

type SshConfig = SshSettings & Pick<Config, 'dataDir'>;

function assembleSsh(config: SshConfig, host: SshHost, wiring: SshWiring) {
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

function listNoRuntimeParts(): readonly Part[] {
  return [];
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
  options: EventsAssembly,
  others: readonly Part[],
) {
  const now = options.clock.now;
  const readFields = makeImpFieldReader(publicParts, others, options.clock);

  return createEventsAndOperations({
    ...options,
    db,
    now,
    listCallerImps: (caller) => listCallerImps(options.imps, caller),
    readEventViews: (listed) =>
      readFields === null ? Promise.resolve(listed) : readFields(listed, [], null),
    requireLive: (queries, principal) => requireLiveCredential(queries, principal, now()),
  });
}
