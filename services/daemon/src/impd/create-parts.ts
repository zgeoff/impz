import type { publicParts } from '@impz/api';
import { parseImpRef } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { RegisteredPart } from '../api/registered-part';
import { buildClaimToken } from '../core/claims/build-claim-token';
import { isForcedStopWrite } from '../core/life/stop/with-forced-stop-rows';
import type { openTableCore } from '../core/tables/open-table-core';
import { buildRefused, isRefused } from '../core/tables/refused';
import { createTurnQueue } from '../core/turns/create-turn-queue';
import { toHeldRecord } from '../core/turns/to-held-record';
import type { HeldRecord } from '../core/turns/types';
import { createCommands } from '../features/commands/create-commands';
import type { CommandDeps } from '../features/commands/create-commands';
import { createLeases } from '../features/leases/create-leases';
import { createTunnels } from '../features/tunnels/create-tunnels';
import { listImps, readImpById } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import { readImpByRef } from '../platform/db/read-imp-by-ref';
import { formatImpTarget } from '../platform/db/read-imp-by-target';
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
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { StartTimer } from '../platform/process/start-timer';
import { createApiAudit } from '../services/access/audit/api-audit';
import type { ApiAudit } from '../services/access/audit/api-audit';
import { withAuditedImpOpen } from '../services/access/audit/with-audited-imp-open';
import { createRevocations, isCallerLive } from '../services/access/auth/revocations';
import type { Revocations } from '../services/access/auth/revocations';
import { checkAccess } from '../services/access/check-access';
import { openAccessTables } from '../services/access/open-access-tables';
import { isHostManager } from '../services/access/principal/is-host-manager';
import { isImpVisible } from '../services/access/principal/is-imp-visible';
import { requireImpChange } from '../services/access/principal/require-imp-change';
import { toCallerError } from '../services/access/to-caller-error';
import { createGuestActivity } from '../services/guest-activity/create-guest-activity';
import { createPrograms } from '../services/programs/create-programs';
import { createWakeProxy } from '../services/wake-proxy/create-wake-proxy';
import type { AgentExecRequest, ConnectedExecStream } from '../vm/agent-client/exec-stream';
import { sendFilesRemove, sendFilesWrite } from '../vm/agent-client/send-files-write';
import { withConnectFailure } from '../vm/agent-client/with-connect-failure';
import type { ReadBrokerExecEnv } from '../vm/guest-channels/broker-exec-env';
import type {
  CreateProgramBackend,
  ExecBackend,
  OpenProgram,
  ProgramRuntime,
} from '../vm/guest-channels/types';
import { createImpdBackground } from './create-write-work';
import folders from './generated-parts/folders.json' with { type: 'json' };
import type { PART_COLUMNS } from './generated-parts/part-columns';
import {
  buildBrokerNotReadyError,
  checkBrokerReady,
  isBrokerRequired,
} from './programs/check-broker-ready';
import { createProgramOpener } from './programs/create-program-opener';
import { mergeEnv } from './programs/merge-env';
import { requireRegisteredParts } from './require-registered-parts';
import { tunnelChannels } from './tunnel-channels';
import type { Part } from './types';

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

export interface CommandDrivers {
  readonly programRuntime: Omit<ProgramRuntime, 'tapSession'>;
  readonly sendToAgent: CommandDeps['files']['sendToAgent'];
  readonly agent?: Partial<ExecBackend> | undefined;
  readonly createAudit?: ((access: ReturnType<typeof openAccessTables>) => ApiAudit) | undefined;
  readonly now?: (() => number) | undefined;
}

interface PartCore
  extends
    CommandDrivers,
    Pick<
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

export function createParts(
  core: PartCore,
  selection?: 'none',
): {
  readonly parts: readonly Part[];
  readonly activity: ReturnType<typeof createGuestActivity> | null;
  readonly access: ReturnType<typeof openAccessTables>;
  readonly wakeProxy: ReturnType<typeof createWakeProxy>;
  readonly audit: ApiAudit;
  readonly revocations: Revocations;
  readonly wirePrograms: (
    readExecEnv: ReadBrokerExecEnv,
    startTimer: StartTimer,
  ) => ProgramBindings;
} {
  const access = openAccessTables({
    ...core,
    dropGrants: (trx, ids, names) => removeTokenGrants(core.readLegacyQueries(trx), ids, names),
  });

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

  const wakeProxy = createWakeProxy();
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
      parts: [],
      activity: null,
      access,
      wakeProxy,
      wirePrograms,
      audit,
      revocations,
    };
  }

  const activity = createGuestActivity();

  const openProgram = createProgramOpener({
    db: core.db,
    runtime: core.programRuntime,
    open: programs.openProgram,
  });

  const parts: readonly RegisteredPart<typeof publicParts, Part>[] = [
    { name: 'access' },
    activity,
    programs,
    createCommands({
      openProgram:
        core.agent === undefined ? openProgram : withProgramOverrides(openProgram, core.agent),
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
    wakeProxy,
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

  core.checkList();
  core.requireOwners(requireRegisteredParts(folders, parts));

  return { parts, activity, access, wakeProxy, wirePrograms, audit, revocations };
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

function withProgramOverrides(open: OpenProgram, agent: Partial<ExecBackend>): OpenProgram {
  return (opening) => {
    const start = opening.start;
    const target = opening.target;
    const name = formatImpTarget(target);

    if (start.kind === 'attach') {
      return agent.openAttach?.(name, start.request, target) ?? open(opening);
    }

    return agent.openExec?.(name, start.request, start.feature, target) ?? open(opening);
  };
}
