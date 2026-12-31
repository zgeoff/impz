import type { CheckedTarget } from '../../core/write-imp/ask';
import type { ImpRecord } from '../../platform/db/list-imps';
import type { AgentAttachRequest, ConnectedExecStream } from '../../vm/agent-client/exec-stream';
import type { StreamGuest } from '../../vm/agent-client/types';
import { requireFeature } from '../../vm/sleep/require-feature';
import {
  checkJoinedSession,
  checkOpenedSession,
  readPreparedGeneration,
} from './check-joined-session';
import type { SessionCheckDeps } from './check-joined-session';
import { mergeEnv } from './merge-env';
import type { OpenGuestProgram, ProgramDrivers, ProgramRequest, ProgramRuntime } from './types';

interface ProgramOpenerDeps extends ProgramDrivers, SessionCheckDeps {
  readonly runtime: ProgramRuntime;
  readonly open: (
    request: ProgramRequest<ImpRecord, ConnectedExecStream>,
  ) => Promise<{ readonly guest: ImpRecord; readonly stream: ConnectedExecStream }>;
}

export function createProgramOpener(deps: Readonly<ProgramOpenerDeps>): OpenGuestProgram {
  const runtime = deps.runtime;

  const toStreamGuest = (imp: ImpRecord): StreamGuest => ({
    id: imp.id,
    name: imp.name,
    dial: runtime.dial(imp),
  });

  const bindTarget = (target: CheckedTarget) => {
    const wait = target.signal === undefined ? {} : { signal: target.signal };

    return {
      openGuest: (previous: ImpRecord | undefined, mode: 'wake' | 'wait') => {
        const selected: CheckedTarget =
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
          const guest = toStreamGuest(imp);

          return required
            ? openPreparedAttach(deps, guest, { request, signal })
            : deps.openStream(guest, { kind: 'attach', request }, signal);
        },
      });

      return { ...opened.stream, impId: opened.guest.id, name: opened.guest.name };
    }

    const request = start.request;
    const feature = start.feature;
    const session = request.session;
    const outer = start.kind === 'agent';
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
          throw deps.buildSetUpError('a command in the agent gets no set-up');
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
      open: (imp, env, signal) =>
        deps.openStream(
          toStreamGuest(imp),
          { kind: 'exec', request: { ...request, ...(env.length > 0 && { env }) } },
          signal,
        ),
      ...(required &&
        session !== undefined && {
          beforeStart: async (imp, signal) => {
            const sessions = await deps.readSessions(toStreamGuest(imp), { op: 'exec', signal });

            const refusal = await checkJoinedSession(deps, {
              impId: imp.id,
              name: session,
              resumeGeneration: request.resumeFrom?.executionGeneration,
              sessions,
            });

            if (refusal !== null) {
              throw refusal;
            }

            return async (stream, stop) => {
              const refused = await checkOpenedSession(deps, {
                impId: imp.id,
                name: session,
                stream,
                sessions,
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
  deps: Pick<ProgramOpenerDeps, 'openCheckedAttach' | 'readSessions' | keyof SessionCheckDeps>,
  guest: StreamGuest,
  options: PreparedAttach,
): Promise<ConnectedExecStream> {
  const request = options.request;
  const signal = options.signal;

  const sessions = await deps.readSessions(guest, { op: 'session.attach', signal });

  const generation = await readPreparedGeneration(deps, {
    impId: guest.id,
    name: request.session,
    sessions,
  });

  const stream = await deps.openCheckedAttach(guest, { request, generation }, signal);

  if (stream === null) {
    throw deps.buildSetUpError(
      `session ${request.session} changed before it could be attached; try again`,
    );
  }

  return stream;
}
