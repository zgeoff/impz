import type { LogCursor, ServiceStatus, ServicesList } from '@impz/agent-protocol';
import { ServiceRestartSchema, ServiceStateSchema } from '@impz/api';
import type { Service, ServiceDef, ServiceList, ServiceLog } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { ImpEventLog } from '../../../platform/db/create-imp-event-log';
import type { ImpRecord } from '../../../platform/db/list-imps';
import type { ImpTarget } from '../../../platform/db/read-imp-by-target';
import {
  buildAgentOutdatedApiError,
  buildConflictError,
  buildForbiddenError,
  buildInvalidStateError,
  buildNotFoundError,
} from '../../../platform/errors/build-not-found-error';
import { ImpdError, isImpdError } from '../../../platform/errors/impd-error';
import type { Principal } from '../../../platform/principal/types';
import type { StartTimer } from '../../../platform/process/start-timer';
import { AgentError } from '../../../vm/agent-client/agent-connection';
import {
  openServiceLogStream,
  sendServicesAdd,
  sendServicesList,
  sendServicesRemove,
  sendServicesRestart,
} from '../../../vm/agent-client/send-services-list';
import type { AgentDial } from '../../../vm/imps-contract/agent-dial';
import { getSignalName } from '../../exec/get-signal-name';
import type { ImpRuntime } from '../imp-runtime';
import { createLogDecoders } from './create-log-decoders';
import type { ServicePortStore } from './create-service-port-store';
import { mergeLogStreams } from './merge-log-streams';
import type { NamedStream } from './merge-log-streams';
import { stopOnReturn } from './stop-on-return';
import { waitForImpChange } from './wait-for-imp-change';

interface ServiceRights {
  readonly canManage: boolean;
  readonly replace?: boolean;
}

interface AddRequest extends ServiceRights {
  // the port that an address of the service's own leads to; left out, the service keeps the one it
  // has
  readonly port?: number | undefined;
}

interface ServiceLogsRequest {
  readonly service: string | undefined;
  readonly lines: number;
  readonly follow: boolean;
}

export interface ServiceApi {
  readonly listServices: (target: ImpTarget) => Promise<ServiceList>;
  readonly addService: (
    target: ImpTarget,
    def: Readonly<ServiceDef>,
    request: AddRequest,
  ) => Promise<void>;
  readonly removeService: (
    target: ImpTarget,
    service: string,
    rights: ServiceRights,
  ) => Promise<void>;
  readonly restartService: (
    target: ImpTarget,
    service: string,
    rights: ServiceRights,
  ) => Promise<void>;
  readonly openServiceLogs: (
    target: ImpTarget,
    request: Readonly<ServiceLogsRequest>,
  ) => Promise<AsyncIteratorObject<ServiceLog, void, undefined>>;

  readonly endLogFollows: () => void;
}

interface ServiceApiParts {
  readonly runtime: Pick<ImpRuntime, 'sendToAgent' | 'openAgentStream' | 'readAgent'>;
  readonly events: Pick<ImpEventLog, 'subscribe'>;
  readonly ports: ServicePortStore;

  readonly readSleptServices: (imp: ImpRecord) => Promise<ServicesList | undefined>;

  // fails when the caller's credential is gone; a call from impd itself names no caller
  readonly requireLive?: (caller: Readonly<Principal> | undefined) => Promise<void>;

  // the listing's deadline and its retry both read this one clock
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
}

interface WaitContext {
  readonly runtime: Pick<ImpRuntime, 'readAgent'>;
  readonly now: () => number;
  readonly startTimer: StartTimer;
}

interface FollowControl {
  readonly readStreams: () => readonly NamedStream[];
  readonly setStreams: (streams: readonly NamedStream[]) => void;
  readonly signal: Readonly<AbortSignal>;

  readonly stop: () => void;
}

interface FollowContext extends WaitContext {
  readonly requireLive: (caller: Readonly<Principal> | undefined) => Promise<void>;
  readonly events: Pick<ImpEventLog, 'subscribe'>;
  readonly restart: { readonly started: boolean };
}

export function createServiceApi(parts: ServiceApiParts): ServiceApi {
  const runtime = parts.runtime;

  const follows = new Set<FollowControl>();

  const restart = { started: false };

  const followContext: FollowContext = {
    runtime,
    events: parts.events,
    requireLive: parts.requireLive ?? (() => Promise.resolve()),
    restart,
    now: parts.clock.now,
    startTimer: parts.clock.schedule,
  };

  const openLogs: ServiceApi['openServiceLogs'] = async (target, request) => {
    if (!request.follow) {
      const opened = await runtime
        .openAgentStream(
          target,
          async (dial) => {
            const services = await listServiceNames(dial, request);

            // the listing awaits, so the credential is checked again right before the streams open
            await followContext.requireLive(target.caller);

            const streams = await openLogStreams(dial, services, request, new Map());

            return {
              streams,
              close: () => {
                stopStreams(streams);
              },
            };
          },
          'services',
        )
        .catch(handleAgentError(request.service ?? ''));

      return stopOnReturn(readLogs(opened.streams), opened.close);
    }

    const found = await runtime.readAgent(target, 'services').catch(handleAgentError(''));

    const control = createFollowControl();

    if (found.dial !== null) {
      const services = await listServiceNames(found.dial, request).catch(handleAgentError(''));

      await followContext.requireLive(target.caller);

      const streams = await openLogStreams(found.dial, services, request, new Map());

      control.setStreams(streams);
    }

    follows.add(control);

    return stopOnReturn(readFollowedLogs(followContext, target, request, control), () => {
      follows.delete(control);
      control.stop();
    });
  };

  const sendAdd = async (
    target: ImpTarget,
    def: Readonly<ServiceDef>,
    request: AddRequest,
  ): Promise<void> => {
    await runtime
      .sendToAgent(
        target,
        async (dial) => {
          if (!request.canManage) {
            const listed = await sendServicesList(dial);

            requireExecRights(listed, def, request.replace === true);
          }

          await sendServicesAdd(
            dial,
            {
              name: def.name,
              argv: [...def.argv],
              ...(def.env !== undefined && { env: [...def.env] }),
              ...(def.cwd !== undefined && { cwd: def.cwd }),
              ...(def.user !== undefined && { user: def.user }),
              ...(def.restart !== undefined && { restart: def.restart }),
            },
            request.replace === true,
          );
        },
        'services',
      )
      .catch(handleAgentError(def.name));
  };

  return {
    listServices: async (target) => {
      const found = await readRunningAgent(followContext, target);

      if (found.dial === null) {
        const slept = await parts.readSleptServices(found.imp);

        return {
          services: (slept?.services ?? []).map((service) => toApiService(service)),
          recorded: slept !== undefined,
        };
      }

      const listed = await sendServicesList(found.dial).catch(handleAgentError(''));

      return { services: listed.services.map((service) => toApiService(service)), recorded: true };
    },

    addService: async (target, def, request) => {
      // claimed first, so a refused address leaves no service running
      const undoPort =
        request.port === undefined
          ? null
          : await parts.ports.setPort(target, def.name, request.port);

      try {
        await sendAdd(target, def, request);
      } catch (error) {
        await undoPort?.();

        throw error;
      }
    },

    removeService: async (target, service, rights) => {
      await runtime
        .sendToAgent(
          target,
          async (dial) => {
            if (!rights.canManage) {
              const listed = await sendServicesList(dial);

              requireNotRoot(listed, service, 'remove');
            }

            await sendServicesRemove(dial, service);
          },
          'services',
        )
        .catch(handleAgentError(service))
        .catch(async (error: unknown) => {
          // a service whose file someone deleted in the guest still gives its address back
          const isGone = isImpdError(error, 'NOT_FOUND');

          if (!isGone || !(await parts.ports.removePort(target, service))) {
            throw error;
          }
        });

      await parts.ports.removePort(target, service);
    },

    restartService: async (target, service, rights) => {
      await runtime
        .sendToAgent(
          target,
          async (dial) => {
            if (!rights.canManage) {
              const listed = await sendServicesList(dial);

              requireNotRoot(listed, service, 'restart');
            }

            await sendServicesRestart(dial, service);
          },
          'services',
        )
        .catch(handleAgentError(service));
    },

    openServiceLogs: openLogs,

    endLogFollows: () => {
      restart.started = true;

      for (const control of follows) {
        control.stop();
      }
    },
  };
}

async function listServiceNames(
  dial: AgentDial,
  request: Readonly<ServiceLogsRequest>,
): Promise<string[]> {
  if (request.service !== undefined) {
    return [request.service];
  }

  const listed = await sendServicesList(dial);

  return listed.services.map((entry) => entry.name);
}

async function openLogStreams(
  dial: AgentDial,
  services: readonly string[],
  request: Readonly<ServiceLogsRequest>,
  cursors: ReadonlyMap<string, LogCursor>,
): Promise<NamedStream[]> {
  const lines = countLinesPerService(request, services.length);
  const streams: NamedStream[] = [];

  try {
    for (const service of services) {
      const stream = await openServiceLogStream(dial, {
        service,
        lines,
        follow: request.follow,
        cursor: cursors.get(service),
      }).catch(handleAgentError(service));

      streams.push({ service, stream });
    }
  } catch (error) {
    stopStreams(streams);
    throw error;
  }

  return streams;
}

const MERGED_LINES = 10_000;

function countLinesPerService(request: Readonly<ServiceLogsRequest>, count: number): number {
  if (request.service !== undefined) {
    return request.lines;
  }

  return Math.min(request.lines, Math.floor(MERGED_LINES / Math.max(count, 1)));
}

function handleAgentError(service: string): (error: unknown) => never {
  return (error) => {
    if (!(error instanceof AgentError)) {
      throw error;
    }

    throw match(error.code)
      .with('NO_SERVICE', () => buildNotFoundError('service', service))
      .with('SERVICE_EXISTS', () => buildConflictError('service', service))
      .with('BAD_REQUEST', () => new ImpdError('BAD_REQUEST', { message: error.detail }))
      .with('AGENT_OUTDATED', () => buildAgentOutdatedApiError(error.message))
      .otherwise(() => error);
  };
}

function stopStreams(streams: readonly NamedStream[]): void {
  for (const entry of streams) {
    entry.stream.close();
  }
}

async function* readLogs(
  streams: readonly NamedStream[],
): AsyncGenerator<ServiceLog, void, undefined> {
  const decoders = createLogDecoders();

  for await (const item of mergeLogStreams(streams, decoders)) {
    if (item.text !== '') {
      yield { type: 'log', service: item.service, text: item.text };
    }
  }

  yield* decoders.readRest();
}

function createFollowControl(): FollowControl {
  const abort = new AbortController();

  let open: readonly NamedStream[] = [];

  return {
    readStreams: () => open,
    setStreams: (streams) => {
      open = streams;
    },
    signal: abort.signal,
    stop: () => {
      abort.abort();

      stopStreams(open);
    },
  };
}

// An imp event can pass before the follow subscribes, so a follow of an imp
// that does not run looks again on a timer too.
const FOLLOW_RECHECK_MS = 5000;
const FOLLOW_RETRY_MS = 500;
const FOLLOW_OPEN_TRIES = 5;

async function* readFollowedLogs(
  context: FollowContext,
  target: ImpTarget,
  request: Readonly<ServiceLogsRequest>,
  control: FollowControl,
): AsyncGenerator<ServiceLog, void, undefined> {
  const cursors = new Map<string, LogCursor>();

  const decoders = createLogDecoders();
  const signal = control.signal;
  let said: ImpRecord['state'] | null = null;
  let failures = 0;

  for (;;) {
    if (control.readStreams().length === 0) {
      const found = await context.runtime.readAgent(target, 'services').catch((error: unknown) => {
        if (isImpdError(error, 'NOT_FOUND')) {
          return null;
        }

        return handleAgentError('')(error);
      });

      if (signal.aborted || found === null) {
        break;
      }

      if (found.dial === null) {
        failures = 0;

        const changed = found.imp.state !== said && found.imp.state !== 'running';

        if (said === null || changed) {
          said = found.imp.state;
          yield { type: 'sleeping', state: found.imp.state };
        }

        const waitMs = found.imp.state === 'running' ? FOLLOW_RETRY_MS : FOLLOW_RECHECK_MS;

        await waitForImpChange(context, target, signal, waitMs);

        continue;
      }

      try {
        const services = await listServiceNames(found.dial, request);

        await context.requireLive(target.caller);

        const streams = await openLogStreams(found.dial, services, request, cursors);

        control.setStreams(streams);

        failures = 0;
      } catch (error) {
        // a credential that went ends the follow, with no retry
        if (isImpdError(error, 'UNAUTHORIZED') || isImpdError(error, 'FORBIDDEN')) {
          throw error;
        }

        failures += 1;

        if (failures >= FOLLOW_OPEN_TRIES) {
          throw error;
        }

        await waitForImpChange(context, target, signal, FOLLOW_RETRY_MS);

        continue;
      }
    }

    if (said !== null) {
      said = null;
      yield { type: 'awake' };
    }

    try {
      for await (const item of mergeLogStreams(control.readStreams(), decoders)) {
        if (item.chunk.kind === 'cursor') {
          cursors.set(item.service, item.chunk.cursor);
        } else if (item.text !== '') {
          yield { type: 'log', service: item.service, text: item.text };
        }
      }
    } catch {
      // The connection drops when the VM sleeps or stops.
    }

    stopStreams(control.readStreams());

    control.setStreams([]);

    if (signal.aborted) {
      break;
    }

    await waitForImpChange(context, target, signal, FOLLOW_RETRY_MS);
  }

  yield* decoders.readRest();

  if (context.restart.started) {
    yield { type: 'restarting' };
  }
}

function requireExecRights(
  listed: ServicesList,
  def: Readonly<ServiceDef>,
  replace: boolean,
): void {
  if (def.user !== undefined && def.user !== listed.imageUser) {
    throw buildForbiddenError(
      `service ${def.name} runs as ${def.user}, not the image's user: that needs the manage scope`,
    );
  }

  const old = listed.services.find((entry) => entry.name === def.name);

  if (replace && old !== undefined && old.root !== false) {
    throw buildForbiddenError(
      `service ${def.name} runs as root: replacing it needs the manage scope`,
    );
  }
}

const LIST_WAIT_MS = 10_000;

async function readRunningAgent(
  context: Readonly<WaitContext>,
  target: ImpTarget,
): Promise<{ readonly imp: ImpRecord; readonly dial: AgentDial | null }> {
  const runtime = context.runtime;
  const deadline = context.now() + LIST_WAIT_MS;

  for (;;) {
    const found = await runtime.readAgent(target);

    if (found.dial !== null || found.imp.state === 'sleeping') {
      return found;
    }

    if (found.imp.state !== 'running' || context.now() > deadline) {
      throw buildInvalidStateError(
        found.imp.state,
        ['running', 'sleeping'],
        'list the services of',
      );
    }

    const waited = Promise.withResolvers<undefined>();

    context.startTimer(() => {
      waited.resolve(undefined);
    }, FOLLOW_RETRY_MS);

    await waited.promise;
  }
}

function toApiService(service: ServiceStatus): Service {
  const def = service.def;
  const exit = service.lastExit;

  return {
    name: service.name,
    state: ServiceStateSchema.parse(service.state),
    pid: service.pid === undefined || service.pid === 0 ? null : service.pid,
    restarts: service.restarts,
    lastExit:
      exit === undefined
        ? null
        : {
            code: exit.code,
            signal: exit.signal === 0 ? null : getSignalName(exit.signal),
          },
    argv: [...(def?.argv ?? [])],
    envKeys: (def?.env ?? []).map((entry) => entry.split('=', 1)[0] ?? entry),
    cwd: def?.cwd ?? null,
    user: def?.user ?? null,
    restart: ServiceRestartSchema.parse(def?.restart ?? 'always'),
    source: def?.source === 'api' ? 'api' : 'image',

    root: service.root ?? true,
  };
}

function requireNotRoot(listed: ServicesList, service: string, action: string): void {
  const found = listed.services.find((entry) => entry.name === service);

  if (found?.root === false) {
    return;
  }

  const why = found === undefined ? 'is not running yet' : 'runs as root';

  throw buildForbiddenError(`service ${service} ${why}: to ${action} it needs the manage scope`);
}
