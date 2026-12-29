import type { publicParts } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { RegisteredPart } from '../api/registered-part';
import type { Config } from '../config';
import { buildClaimToken } from '../core/claims/build-claim-token';
import { isForcedStopWrite } from '../core/life/stop/with-forced-stop-rows';
import type { openTableCore } from '../core/tables/open-table-core';
import { buildRefused, isRefused } from '../core/tables/refused';
import { createTurnQueue } from '../core/turns/create-turn-queue';
import { toHeldRecord } from '../core/turns/to-held-record';
import type { HeldRecord } from '../core/turns/types';
import { requireHttpsLabel } from '../features/https/require-https-label';
import { wireHttpsService } from '../features/https/wire-https-service';
import { createLeases } from '../features/leases/create-leases';
import { createTunnels } from '../features/tunnels/create-tunnels';
import { readServePorts } from '../host-net/net/read-serve-ports';
import type { TailscaleStatus } from '../host-net/net/tailscale-status';
import { listColdBoots } from '../platform/db/list-cold-boots';
import { listImps, readImpById } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import { removeTokenGrants } from '../platform/db/remove-token-grants';
import { readStoredClaimKey } from '../platform/db/to-imp-claim';
import { toLegacyPrincipal } from '../platform/db/to-legacy-principal';
import { toPrincipalSub } from '../platform/db/to-principal-id';
import { publishJoined } from '../platform/db/with-imp-transaction';
import { ImpdError } from '../platform/errors/impd-error';
import { createPublicScope } from '../platform/http/proxy/build-credential-hash';
import { createPublicLimits } from '../platform/http/proxy/public-limits';
import type { ProxyIngress } from '../platform/http/proxy/types';
import type { CommandRunner } from '../platform/process/command-runner';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { StartTimer } from '../platform/process/start-timer';
import type { TickerTimer } from '../platform/process/ticker';
import { openAccessTables } from '../services/access/open-access-tables';
import { createGuestActivity } from '../services/guest-activity/create-guest-activity';
import { createPrograms } from '../services/programs/create-programs';
import { createWakeProxy } from '../services/wake-proxy/create-wake-proxy';
import {
  openAttachStream,
  openCheckedAttachStream,
  openExecStream,
  openTapStream,
} from '../vm/agent-client/exec-stream';
import type { AgentAttachRequest, ConnectedExecStream } from '../vm/agent-client/exec-stream';
import { isAgentError } from '../vm/agent-client/is-agent-error';
import { sendActivity } from '../vm/agent-client/send-agent-request';
import { withConnectFailure } from '../vm/agent-client/with-connect-failure';
import type { ReadBrokerExecEnv } from '../vm/guest-channels/broker-exec-env';
import type { CreateProgramBackend } from '../vm/guest-channels/types';
import type { AgentDial } from '../vm/imps-contract/agent-dial';
import { requireFeature } from '../vm/sleep/require-feature';
import { createHttpsDatabaseBindings } from './create-https-database-bindings';
import folders from './generated-parts/folders.json' with { type: 'json' };
import type { PART_COLUMNS } from './generated-parts/part-columns';
import {
  checkBrokerAttach,
  checkOpenedSession,
  readPreparedGeneration,
} from './programs/check-broker-attach';
import {
  buildBrokerNotReadyError,
  checkBrokerReady,
  isBrokerRequired,
} from './programs/check-broker-ready';
import { mergeEnv } from './programs/merge-env';
import { requireRegisteredParts } from './require-registered-parts';
import { tunnelChannels } from './tunnel-channels';
import type { Part } from './types';
import { wireSsh } from './wire-ssh';
import { withColdBoots } from './with-cold-boots';

export { createTrustBundle } from '../features/moves/trust/create-trust-bundle';
export type { TrustBundle } from '../features/moves/trust/create-trust-bundle';
export { loadOrCreateHostKey } from '../features/moves/trust/load-or-create-host-key';
export { readValue as readHostIdentity } from '../services/host-identity/read-value';
export { createWakeProxy } from '../services/wake-proxy/create-wake-proxy';

type Tables = Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>;

export interface PartTurns {
  readonly withImp: <T>(target: ImpTarget, work: (held: HeldRecord) => Promise<T>) => Promise<T>;
  readonly requireRunningImp: (imp: HeldRecord) => Promise<HeldRecord>;
}

interface PartCore extends Pick<
  Tables,
  | 'imps'
  | 'openClaims'
  | 'openTables'
  | 'appendChange'
  | 'transact'
  | 'requireOwners'
  | 'readLegacyQueries'
> {
  readonly stopping: AbortSignal;
  readonly checkList: () => void;
  readonly db: ImpDatabase;
  readonly turns: PartTurns;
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

export function createParts(
  core: PartCore,
  selection?: 'none',
  httpsOptions?: HttpsAssembly,
): {
  readonly earlyParts: readonly Part[];
  readonly createRuntimeParts: (...args: Parameters<typeof wireSsh>) => readonly Part[];
  readonly https: ReturnType<typeof wireHttpsService> | null;
  readonly activity: ReturnType<typeof createGuestActivity> | null;
  readonly access: ReturnType<typeof openAccessTables>;
  readonly wakeProxy: ReturnType<typeof createWakeProxy>;
  readonly wirePrograms: (
    readExecEnv: ReadBrokerExecEnv,
    startTimer: StartTimer,
  ) => ProgramBindings;
} {
  const access = openAccessTables({
    ...core,
    dropGrants: (trx, ids, names) => removeTokenGrants(core.readLegacyQueries(trx), ids, names),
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
    core.checkList();
    core.requireOwners(new Set(['access']));

    return {
      earlyParts: [],
      createRuntimeParts: () => [],
      https: null,
      activity: null,
      access,
      wakeProxy,
      wirePrograms,
    };
  }

  const activity = createGuestActivity();
  const https = httpsOptions?.config.https ? assembleHttps(core.db, httpsOptions) : null;

  const services: readonly RegisteredPart<typeof publicParts, Part>[] = [
    { name: 'access' },
    activity,
    programs,
    wakeProxy,
  ];

  const features: readonly RegisteredPart<typeof publicParts, Part>[] = [
    https ?? { name: 'https', readHostInfo: () => Promise.resolve(null) },
    createTunnels(tunnelChannels),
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
  const { ssh: sshFolder, ...earlyFolders } = folders;

  core.checkList();

  invariant(sshFolder === 'features', 'No feature folder for SSH');

  core.requireOwners(requireRegisteredParts(earlyFolders, earlyParts));

  return {
    earlyParts,
    https,
    activity,
    access,
    wakeProxy,
    wirePrograms,
    createRuntimeParts: (...args) => {
      const parts: readonly RegisteredPart<typeof publicParts, Part>[] = [
        ...services,
        wireSsh(...args),
        ...features,
      ];

      requireRegisteredParts(folders, parts);

      return parts;
    },
  };
}

function wireProgramBackend(
  db: ImpDatabase,
  programs: ReturnType<typeof createPrograms<ImpRecord, ConnectedExecStream>>,
  readExecEnv: ReadBrokerExecEnv,
  startTimer: StartTimer,
): CreateProgramBackend {
  return (runtime) => {
    programs.addSetUp({
      prepare: async (imp, requested, required, signal) => {
        const broker = await withConnectFailure({ imp: imp.name, op: 'exec' }, () =>
          readExecEnv(imp, runtime.dial(imp), signal),
        );

        const base = broker.kind === 'ready' ? broker.env : [];
        const env = mergeEnv(base, requested);
        const refusal = required ? checkBrokerReady(broker, env) : null;

        if (refusal !== null) {
          return refusal;
        }

        return { vmId: imp.vmId, env };
      },
      startTimer,
      refuseTimeout: (durationMs) =>
        buildBrokerNotReadyError(
          `the broker CA setup did not finish within ${String(durationMs)} ms`,
        ),
      refuseEarlierBoot: () =>
        buildBrokerNotReadyError('the imp booted again after the broker CA step'),
    });

    programs.onSessionOpened(runtime.tapSession);

    const bindTarget = (target: ImpTarget) => {
      const wait = target.signal === undefined ? {} : { signal: target.signal };

      return {
        openGuest: (previous: ImpRecord | undefined, mode: 'wake' | 'wait') => {
          const selected: ImpTarget =
            previous === undefined ? target : { ...target, kind: 'resolved', imp: previous };

          return runtime.openGuest(selected, { countAs: 'exec', mode, ...wait });
        },
        withGuest: <Result>(guest: ImpRecord, run: (held: ImpRecord) => Promise<Result>) =>
          runtime.withImp({ ...target, kind: 'resolved', imp: guest }, run, wait),
      };
    };

    return {
      openExec: async (name, request, feature, resolved) => {
        const target = resolved ?? { kind: 'name', name };
        const required = isBrokerRequired(request.require);
        const session = request.session;
        const outer = request.outer === true;
        const op = outer ? 'exec.outer' : 'exec';
        const setUp = required ? 'required' : 'optional';
        const requestedEnv = request.env ?? [];

        const opened = await programs.openProgram({
          target: bindTarget(target),
          kind: session === undefined || outer ? 'program' : 'session',
          session: outer ? undefined : session,
          wakes: true,
          setUp: outer ? 'skip' : setUp,
          signal: target.signal,
          env: outer ? requestedEnv : mergeEnv([], requestedEnv),
          checkGuest: (imp) => {
            if (required && outer) {
              throw buildBrokerNotReadyError('an exec in the agent gets no broker variables');
            }

            const paths = runtime.findPaths(imp.id);

            const features = [
              session === undefined ? undefined : ('sessions' as const),
              feature,
              request.dropSysAdmin === true ? ('drop-sys-admin' as const) : undefined,
              outer ? ('outer-exec' as const) : undefined,
            ];

            for (const needed of features) {
              if (needed !== undefined) {
                requireFeature(paths, needed);
              }
            }
          },
          open: (imp, env, signal) => {
            const opening = withConnectFailure({ imp: imp.name, op }, () =>
              openExecStream(
                runtime.dial(imp),
                { ...request, ...(env.length > 0 && { env }) },
                { signal },
              ),
            );

            return session === undefined || outer ? opening : withColdBoots(db, imp.id, opening);
          },
          ...(required &&
            session !== undefined && {
              beforeStart: async (imp, signal) => {
                const activity = await withConnectFailure({ imp: imp.name, op }, () =>
                  sendActivity(runtime.dial(imp), undefined, signal),
                );

                const refusal = await checkBrokerAttach(db, {
                  impId: imp.id,
                  name: session,
                  resumeGeneration: request.resumeFrom?.executionGeneration,
                  sessions: activity.sessions,
                });

                if (refusal !== null) {
                  throw refusal;
                }

                return async (stream, stop) => {
                  const refused = await checkOpenedSession(db, {
                    impId: imp.id,
                    name: session,
                    stream,
                    sessions: activity.sessions,
                    signal: stop,
                  });

                  if (refused !== null) {
                    throw refused;
                  }
                };
              },
            }),
        });

        return { ...opened.stream, impId: opened.guest.id, name: opened.guest.name };
      },
      openAttach: async (name, request, resolved) => {
        const target = resolved ?? { kind: 'name', name };
        const required = isBrokerRequired(request.require);

        const opened = await programs.openProgram({
          target: bindTarget(target),
          kind: 'attach',
          session: required ? request.session : undefined,
          wakes: request.wake ?? true,
          setUp: required ? 'required' : 'skip',
          signal: target.signal,
          env: [],
          open: (imp, _env, signal) => {
            const dial = runtime.dial(imp);

            if (required) {
              return openPreparedAttach(db, imp, dial, { request, signal });
            }

            return withColdBoots(db, imp.id, openAttachStream(dial, request, undefined, signal));
          },
        });

        return { ...opened.stream, impId: opened.guest.id, name: opened.guest.name };
      },
    };
  };
}

interface PreparedAttach {
  readonly request: AgentAttachRequest;
  readonly signal: AbortSignal | undefined;
}

async function openPreparedAttach(
  db: ImpDatabase,
  imp: ImpRecord,
  dial: AgentDial,
  options: PreparedAttach,
): Promise<ConnectedExecStream> {
  const request = options.request;
  const signal = options.signal;

  const activity = await withConnectFailure({ imp: imp.name, op: 'session.attach' }, () =>
    sendActivity(dial, undefined, signal),
  );

  const generation = await readPreparedGeneration(db, {
    impId: imp.id,
    name: request.session,
    sessions: activity.sessions,
  });

  // The guest replaces its viewer before STARTED, so all database reads finish first.
  const coldBoots = await listColdBoots(db, imp.id);

  const stream = await withColdBoots(
    db,
    imp.id,
    openPreparedAgentStream(dial, options, generation),
    coldBoots,
  );

  if (stream.output?.continuity !== 'offsets' || stream.output.executionGeneration !== generation) {
    stream.close();
    throw buildAttachChangedError(request.session);
  }

  return stream;
}

async function openPreparedAgentStream(
  dial: AgentDial,
  options: PreparedAttach,
  generation: string | null,
): Promise<ConnectedExecStream> {
  const request = options.request;
  const signal = options.signal;

  const checked = await toSettledResult(openCheckedAttachStream(dial, request, generation, signal));

  if (checked.status === 'fulfilled') {
    return checked.value;
  }

  if (isAgentError(checked.reason, 'SESSION_CHANGED')) {
    throw buildAttachChangedError(request.session);
  }

  if (!isAgentError(checked.reason, 'UNKNOWN_OP')) {
    throw checked.reason;
  }

  if (generation === null) {
    // A tap carries the same recovery data as an attach and leaves terminal control alone.
    const probe = await toSettledResult(
      openTapStream(dial, request.session, undefined, { signal }),
    );

    if (probe.status === 'fulfilled') {
      probe.value.close();
      throw buildAttachChangedError(request.session);
    }

    if (isAgentError(probe.reason, 'BAD_REQUEST')) {
      throw buildAttachChangedError(request.session);
    }

    if (!isAgentError(probe.reason, 'AGENT_OUTDATED')) {
      throw probe.reason;
    }
  }

  return openAttachStream(dial, request, undefined, signal);
}

function buildAttachChangedError(session: string): Error {
  return buildBrokerNotReadyError(`session ${session} changed before it could be attached`);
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
