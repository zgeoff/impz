import type { publicParts } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import invariant from 'tiny-invariant';
import type { RegisteredPart } from '../api/registered-part';
import type { openTableCore } from '../core/tables/open-table-core';
import { buildRefused } from '../core/tables/refused';
import { toHeldRecord } from '../core/turns/to-held-record';
import type { HeldRecord } from '../core/turns/types';
import { createLeases } from '../features/leases/create-leases';
import { createTunnels } from '../features/tunnels/create-tunnels';
import { checkBrokerAttach, checkOpenedSession } from '../imps/exec/check-broker-attach';
import {
  buildBrokerNotReadyError,
  checkBrokerReady,
  isBrokerRequired,
} from '../imps/exec/check-broker-ready';
import { mergeEnv } from '../imps/exec/merge-env';
import type { ImpGuest } from '../imps/imps/imp-context';
import type { CreateProgramBackend } from '../imps/imps/imp-runtime';
import { requireFeature } from '../imps/imps/require-feature';
import { withConnectFailure } from '../imps/imps/with-connect-failure';
import { listImps, readImpById } from '../platform/db/list-imps';
import type { ImpRecord } from '../platform/db/list-imps';
import type { ImpDatabase } from '../platform/db/open-database';
import type { ImpTarget } from '../platform/db/read-imp-by-target';
import { toLegacyPrincipal } from '../platform/db/to-legacy-principal';
import { toPrincipalSub } from '../platform/db/to-principal-id';
import { publishJoined } from '../platform/db/with-imp-transaction';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { createGuestActivity } from '../services/guest-activity/create-guest-activity';
import { createPrograms } from '../services/programs/create-programs';
import { openAttachStream, openExecStream } from '../vm/agent-client/exec-stream';
import type { ConnectedExecStream } from '../vm/agent-client/exec-stream';
import { sendActivity } from '../vm/agent-client/send-agent-request';
import folders from './generated-parts/folders.json' with { type: 'json' };
import type { PART_COLUMNS } from './generated-parts/part-columns';
import { requireRegisteredParts } from './require-registered-parts';
import { tunnelChannels } from './tunnel-channels';
import type { Part } from './types';
import { withColdBoots } from './with-cold-boots';

export { readValue as readHostIdentity } from '../services/host-identity/read-value';

type Tables = Awaited<ReturnType<typeof openTableCore<typeof PART_COLUMNS>>>;

export interface PartTurns {
  readonly withImp: <T>(target: ImpTarget, work: (held: HeldRecord) => Promise<T>) => Promise<T>;
  readonly requireRunningImp: (imp: HeldRecord) => Promise<HeldRecord>;
}

interface PartCore extends Pick<
  Tables,
  'imps' | 'openTables' | 'appendChange' | 'transact' | 'requireOwners'
> {
  readonly stopping: AbortSignal;
  readonly checkList: () => void;
  readonly db: ImpDatabase;
  readonly turns: PartTurns;
}

interface ProgramBindings {
  readonly createPrograms: CreateProgramBackend;
  readonly readExecEnv: ImpGuest['readExecEnv'];
}

export function createParts(
  core: PartCore,
  selection?: 'none',
): {
  readonly parts: readonly Part[];
  readonly activity: ReturnType<typeof createGuestActivity> | null;
  readonly wirePrograms: (readExecEnv: ImpGuest['readExecEnv']) => ProgramBindings;
} {
  const programs = createPrograms<ImpRecord, ConnectedExecStream>({
    readCurrent: (id) => readImpById(core.db, id),
    logFailure: (imp, stage, error) => {
      getImpdLogger('imps')
        .with({ imp: imp.name })
        .warning('program {stage} failed: {error}', { stage, error: getErrorMessage(error) });
    },
  });

  const wirePrograms = (readExecEnv: ImpGuest['readExecEnv']): ProgramBindings => ({
    createPrograms: wireProgramBackend(core.db, programs, readExecEnv),
    readExecEnv,
  });

  if (selection === 'none') {
    core.checkList();
    core.requireOwners(new Set());

    return { parts: [], activity: null, wirePrograms };
  }

  const activity = createGuestActivity();

  const parts: readonly RegisteredPart<typeof publicParts, Part>[] = [
    activity,
    programs,
    createTunnels(tunnelChannels),
    createLeases({
      openTables: core.openTables,
      writeImp: core.imps.writeImp,
      transact: core.transact,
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
          isHidden: row.moveState === 'receiving' || row.moveState === 'moved',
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

  return { parts, activity, wirePrograms };
}

function wireProgramBackend(
  db: ImpDatabase,
  programs: ReturnType<typeof createPrograms<ImpRecord, ConnectedExecStream>>,
  readExecEnv: ImpGuest['readExecEnv'],
): CreateProgramBackend {
  return (runtime) => {
    programs.addSetUp({
      prepare: async (imp, requested, required) => {
        const broker = await withConnectFailure({ imp: imp.name, op: 'exec' }, () =>
          readExecEnv(imp, runtime.dial(imp)),
        );

        const base = broker.kind === 'ready' ? broker.env : [];
        const env = mergeEnv(base, requested);
        const refusal = required ? checkBrokerReady(broker, env) : null;

        if (refusal !== null) {
          return refusal;
        }

        if (!required && broker.kind === 'untrusted') {
          return buildBrokerNotReadyError(broker.detail);
        }

        return { vmId: imp.vmId, env };
      },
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
          open: (imp, env) => {
            const opening = withConnectFailure({ imp: imp.name, op }, () =>
              openExecStream(
                runtime.dial(imp),
                { ...request, ...(env.length > 0 && { env }) },
                { signal: target.signal },
              ),
            );

            return session === undefined || outer ? opening : withColdBoots(db, imp.id, opening);
          },
          ...(required &&
            session !== undefined && {
              beforeStart: async (imp) => {
                const activity = await withConnectFailure({ imp: imp.name, op }, () =>
                  sendActivity(runtime.dial(imp)),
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

                return async (stream) => {
                  const refused = await checkOpenedSession(db, {
                    impId: imp.id,
                    name: session,
                    stream,
                    sessions: activity.sessions,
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
          wakes: request.wake ?? true,
          setUp: required ? 'required' : 'skip',
          signal: target.signal,
          env: [],
          open: (imp) =>
            withColdBoots(
              db,
              imp.id,
              openAttachStream(runtime.dial(imp), request, undefined, target.signal),
            ),
          ...(required && {
            checkAttach: async (imp, stream) => {
              const refused = await checkOpenedSession(db, {
                impId: imp.id,
                name: request.session,
                stream: { created: false, output: stream.output },
                sessions: [],
              });

              if (refused !== null) {
                throw refused;
              }
            },
          }),
        });

        return { ...opened.stream, impId: opened.guest.id, name: opened.guest.name };
      },
    };
  };
}
