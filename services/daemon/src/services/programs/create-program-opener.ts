import { isRefused } from '../../core/tables/refused';
import type { Refused } from '../../core/tables/refused';
import type { AgentAttachRequest, ConnectedExecStream } from '../../vm/agent-client/exec-stream';
import type { StreamGuest } from '../../vm/agent-client/types';
import { checkJoinedSession } from './check-joined-session';
import { checkOpenedSession } from './check-opened-session';
import type { createPrograms } from './create-programs';
import { mergeEnv } from './merge-env';
import { readPreparedGeneration } from './read-prepared-generation';
import { toAgentStart } from './to-agent-start';
import type {
  AgentStart,
  OpenProgram,
  ProgramDrivers,
  ProgramGuest,
  ProgramGuests,
  ProgramRequest,
  SessionCheckDeps,
} from './types';

interface ProgramOpenerDeps extends ProgramDrivers, SessionCheckDeps {
  readonly guests: ProgramGuests;
  readonly open: ReturnType<typeof createPrograms>['openProgram'];
}

export function createProgramOpener(deps: Readonly<ProgramOpenerDeps>): OpenProgram {
  return async (id, by, opening) => {
    const start = toAgentStart(opening.start);
    const required = opening.needsSetUp;

    const plan =
      start.kind === 'attach'
        ? planAttach(deps, start.request, required)
        : planExec(deps, start, required);

    const opened = await deps.open({
      ...plan,
      guests: deps.guests,
      ask: { id, by, signal: opening.signal },
      wakes: opening.wakes,
    });

    return isRefused(opened) ? opened : { ...opened.stream, impID: id, name: opened.imp.name };
  };
}

type ProgramPlan = Omit<ProgramRequest, 'guests' | 'ask' | 'wakes'>;

function planAttach(
  deps: ProgramOpenerDeps,
  request: AgentAttachRequest,
  required: boolean,
): ProgramPlan {
  return {
    kind: 'attach',
    session: required ? request.session : undefined,
    setUp: required ? 'required' : 'skip',
    env: [],
    open: (opened, _env, signal) => {
      const guest = toStreamGuest(opened);

      return required
        ? openPreparedAttach(deps, guest, { request, signal })
        : deps.openStream(guest, { kind: 'attach', request }, signal);
    },
  };
}

function toStreamGuest(guest: ProgramGuest): StreamGuest {
  return { id: guest.imp.id, name: guest.imp.name, dial: guest.dial };
}

interface PreparedAttach {
  readonly request: AgentAttachRequest;
  readonly signal: AbortSignal;
}

async function openPreparedAttach(
  deps: Pick<ProgramOpenerDeps, 'openCheckedAttach' | 'readSessions' | keyof SessionCheckDeps>,
  guest: StreamGuest,
  options: PreparedAttach,
): Promise<ConnectedExecStream | Refused> {
  const request = options.request;
  const signal = options.signal;

  const sessions = await deps.readSessions(guest, { op: 'session.attach', signal });

  if (isRefused(sessions)) {
    return sessions;
  }

  const generation = await readPreparedGeneration(deps, {
    impId: guest.id,
    name: request.session,
    sessions,
  });

  if (isRefused(generation)) {
    return generation;
  }

  const stream = await deps.openCheckedAttach(guest, { request, generation }, signal);

  return (
    stream ??
    deps.buildSetUpRefusal(
      `session ${request.session} changed before it could be attached; try again`,
    )
  );
}

function planExec(
  deps: ProgramOpenerDeps,
  start: Exclude<AgentStart, { readonly kind: 'attach' }>,
  required: boolean,
): ProgramPlan {
  const request = start.request;
  const session = request.session;
  const outer = start.kind === 'agent';
  const setUp = required ? 'required' : 'optional';
  const requestedEnv = request.env ?? [];

  return {
    kind: session === undefined || outer ? 'program' : 'session',
    session: outer ? undefined : session,
    setUp: outer ? 'skip' : setUp,
    env: outer ? requestedEnv : mergeEnv([], requestedEnv),
    checkGuest: (guest) => {
      if (required && outer) {
        return deps.buildSetUpRefusal('a command in the agent gets no set-up');
      }

      const features = [
        session === undefined ? undefined : ('sessions' as const),
        start.feature,
        request.dropSysAdmin === true ? ('drop-sys-admin' as const) : undefined,
      ];

      for (const needed of features) {
        const refusal = needed === undefined ? null : deps.checkFeature(guest.imp.id, needed);

        if (refusal !== null) {
          return refusal;
        }
      }

      return null;
    },
    open: (guest, env, signal) =>
      deps.openStream(
        toStreamGuest(guest),
        { kind: 'exec', request: { ...request, ...(env.length > 0 && { env }) } },
        signal,
      ),
    ...(required &&
      session !== undefined && {
        beforeStart: async (guest, signal) => {
          const sessions = await deps.readSessions(toStreamGuest(guest), { op: 'exec', signal });

          if (isRefused(sessions)) {
            return sessions;
          }

          const refusal = await checkJoinedSession(deps, {
            impId: guest.imp.id,
            name: session,
            resumeGeneration: request.resumeFrom?.executionGeneration,
            sessions,
          });

          return (
            refusal ??
            ((stream, stop) =>
              checkOpenedSession(deps, {
                impId: guest.imp.id,
                name: session,
                stream,
                sessions,
                signal: stop,
              }))
          );
        },
      }),
  };
}
