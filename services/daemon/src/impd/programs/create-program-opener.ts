import { toSettledResult } from '@zgeoff/std';
import { listColdBoots } from '../../platform/db/list-cold-boots';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { ImpDatabase } from '../../platform/db/open-database';
import type { ImpTarget } from '../../platform/db/read-imp-by-target';
import type { ProgramRequest } from '../../services/programs/types';
import {
  openAttachStream,
  openCheckedAttachStream,
  openExecStream,
  openTapStream,
} from '../../vm/agent-client/exec-stream';
import type { AgentAttachRequest, ConnectedExecStream } from '../../vm/agent-client/exec-stream';
import { isAgentError } from '../../vm/agent-client/is-agent-error';
import { sendActivity } from '../../vm/agent-client/send-agent-request';
import { withConnectFailure } from '../../vm/agent-client/with-connect-failure';
import type { OpenProgram, ProgramRuntime } from '../../vm/guest-channels/types';
import type { AgentDial } from '../../vm/imps-contract/agent-dial';
import { requireFeature } from '../../vm/sleep/require-feature';
import { withColdBoots } from '../with-cold-boots';
import {
  checkBrokerAttach,
  checkOpenedSession,
  readPreparedGeneration,
} from './check-broker-attach';
import { buildBrokerNotReadyError } from './check-broker-ready';
import { mergeEnv } from './merge-env';

interface ProgramOpenerDeps {
  readonly db: ImpDatabase;
  readonly runtime: Omit<ProgramRuntime, 'tapSession'>;
  readonly open: (
    request: ProgramRequest<ImpRecord, ConnectedExecStream>,
  ) => Promise<{ readonly guest: ImpRecord; readonly stream: ConnectedExecStream }>;
}

export function createProgramOpener(deps: Readonly<ProgramOpenerDeps>): OpenProgram {
  const db = deps.db;
  const runtime = deps.runtime;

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

  return async (opening) => {
    const start = opening.start;
    const target = opening.target;
    const wakes = opening.wakes;
    const required = opening.needsSetUp;

    if (start.kind === 'attach') {
      const request = start.request;

      const opened = await deps.open({
        target: bindTarget(target),
        kind: 'attach',
        session: required ? request.session : undefined,
        wakes,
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
    }

    const request = start.request;
    const feature = start.feature;
    const session = request.session;
    const outer = start.kind === 'agent';
    const op = outer ? 'exec.outer' : 'exec';
    const setUp = required ? 'required' : 'optional';
    const requestedEnv = request.env ?? [];

    const opened = await deps.open({
      target: bindTarget(target),
      kind: session === undefined || outer ? 'program' : 'session',
      session: outer ? undefined : session,
      wakes,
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
        const starting = withConnectFailure({ imp: imp.name, op }, () =>
          openExecStream(
            runtime.dial(imp),
            { ...request, ...(env.length > 0 && { env }) },
            { signal },
          ),
        );

        return session === undefined || outer ? starting : withColdBoots(db, imp.id, starting);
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
