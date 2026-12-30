import type { LogCursor } from '@impz/agent-protocol';
import type { Service, ServiceDef, ServiceList, ServiceLog } from '@impz/api';
import { isRecord } from '@zgeoff/std';
import type { Clock } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { Ask } from '../../core/write-imp/ask';
import { createLogDecoders } from './create-log-decoders';
import { mergeLogStreams } from './merge-log-streams';
import type { NamedStream } from './merge-log-streams';
import { readRunningAgent } from './read-running-agent';
import type { WaitContext } from './read-running-agent';
import { requireNotRoot, requireServiceAuthority } from './require-service-authority';
import { stopOnReturn } from './stop-on-return';
import type {
  AddressSend,
  AgentDial,
  GuestEvents,
  GuestRecord,
  ImpTarget,
  PendingAddress,
  Principal,
  ServiceAddresses,
  ServiceCalls,
  ServiceRuntime,
} from './types';
import { waitForImpChange } from './wait-for-imp-change';

interface ServiceRights {
  readonly probeManage: () => Promise<boolean>;
  readonly replace?: boolean;
}

interface AddRequest extends ServiceRights {
  // the port that an address of the service's own leads to; left out, the service keeps the one it
  // has
  readonly port?: number | undefined;
  readonly ask: Ask;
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
    rights: ServiceRights & { readonly ask: Ask },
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

interface ServiceReadParts {
  readonly runtime: ServiceRuntime;
  readonly guest: ServiceCalls;
  readonly events: GuestEvents;

  readonly readSleptServices: (imp: GuestRecord) => Promise<readonly Service[] | undefined>;
  readonly readRunningServices: (imp: GuestRecord, dial: AgentDial) => Promise<ServiceList>;

  // fails when the caller's credential is gone; a call from impd itself names no caller
  readonly requireLive?: (caller: Readonly<Principal> | undefined) => Promise<void>;

  // the listing's deadline and its retry both read this one clock
  readonly clock: Pick<Clock, 'now' | 'schedule'>;
}

interface ServiceApiParts extends ServiceReadParts {
  readonly addresses: ServiceAddresses;
}

interface FollowControl {
  readonly readStreams: () => readonly NamedStream[];
  readonly setStreams: (streams: readonly NamedStream[]) => void;
  readonly signal: Readonly<AbortSignal>;

  readonly stop: () => void;
}

interface FollowContext extends WaitContext {
  readonly requireLive: (caller: Readonly<Principal> | undefined) => Promise<void>;
  readonly events: GuestEvents;
  readonly restart: { readonly started: boolean };
}

/* @internal */
export function createServiceReads(
  parts: ServiceReadParts,
): Pick<ServiceApi, 'listServices' | 'openServiceLogs' | 'endLogFollows'> {
  const runtime = parts.runtime;

  const follows = new Set<FollowControl>();

  const restart = { started: false };

  const followContext: FollowContext = {
    runtime,
    guest: parts.guest,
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
            const services = await listServiceNames(parts.guest, dial, request);

            // the listing awaits, so the credential is checked again right before the streams open
            await followContext.requireLive(target.caller);

            const streams = await openLogStreams(parts.guest, dial, services, {
              request,
              cursors: new Map(),
            });

            return {
              streams,
              close: () => {
                stopStreams(streams);
              },
            };
          },
          'services',
        )
        .catch(makeAgentErrorHandler(parts.guest, request.service ?? ''));

      return stopOnReturn(readLogs(opened.streams), opened.close);
    }

    const found = await runtime
      .readAgent(target, 'services')
      .catch(makeAgentErrorHandler(parts.guest, ''));

    const control = createFollowControl();

    if (found.dial !== null) {
      const services = await listServiceNames(parts.guest, found.dial, request).catch(
        makeAgentErrorHandler(parts.guest, ''),
      );

      await followContext.requireLive(target.caller);

      const streams = await openLogStreams(parts.guest, found.dial, services, {
        request,
        cursors: new Map(),
      });

      control.setStreams(streams);
    }

    follows.add(control);

    return stopOnReturn(readFollowedLogs(followContext, target, request, control), () => {
      follows.delete(control);
      control.stop();
    });
  };

  return {
    listServices: async (target) => {
      const found = await readRunningAgent(followContext, target);

      if (found.dial === null) {
        const slept = await parts.readSleptServices(found.imp);

        return {
          services: slept ?? [],
          recorded: slept !== undefined,
        };
      }

      return parts
        .readRunningServices(found.imp, found.dial)
        .catch(makeAgentErrorHandler(parts.guest, ''));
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

export function createServiceApi(parts: ServiceApiParts): ServiceApi {
  const runtime = parts.runtime;

  const observeGuest = (target: ImpTarget, row: PendingAddress) =>
    runtime.sendToAgent(
      target,
      async (dial, imp) => {
        const service = await parts.guest.readAttempt(dial, row.service, row.attempt);

        return { service, vmId: imp.vmId };
      },
      'services',
    );

  const sendAdd = async (
    target: ImpTarget,
    def: Readonly<ServiceDef>,
    request: AddRequest,
    send: AddressSend,
  ): Promise<void> => {
    await runtime
      .sendToAgent(
        target,
        async (dial, imp) => {
          const nonRoot = !(await request.probeManage());
          const attempt = send.attempt;
          const listed = nonRoot ? await parts.guest.list(dial) : null;

          if (listed !== null) {
            requireServiceAuthority(parts.guest, listed, def, request.replace === true);
          }

          if (attempt !== undefined) {
            await parts.guest.prepare(dial, def.name, attempt);
          }

          const guard = attempt !== undefined || nonRoot ? { attempt, nonRoot } : undefined;

          await send.beforeSend(imp.vmId);
          await parts.guest.add(dial, def, request.replace === true, guard);
        },
        'services',
      )
      .catch(makeAgentErrorHandler(parts.guest, def.name));
  };

  return {
    ...createServiceReads(parts),
    addService: (target, def, request) =>
      parts.addresses.runAdd(request.ask, def.name, request.port, {
        send: (options) => sendAdd(target, def, request, options),
        readGuest: (row) => observeGuest(target, row),
      }),
    removeService: (target, service, rights) =>
      parts.addresses.runRemove(rights.ask, service, {
        send: async (options) => {
          try {
            await runtime.sendToAgent(
              target,
              async (dial, imp) => {
                const nonRoot = !(await rights.probeManage());
                const attempt = options.attempt;

                if (nonRoot) {
                  const listed = await parts.guest.list(dial);

                  requireNotRoot(parts.guest, listed, service, 'remove');
                }

                if (attempt !== undefined) {
                  await parts.guest.prepare(dial, service, attempt);
                }

                const guard = attempt !== undefined || nonRoot ? { attempt, nonRoot } : undefined;

                await options.beforeSend(imp.vmId);
                await parts.guest.remove(dial, service, guard);
              },
              'services',
            );
          } catch (error) {
            makeAgentErrorHandler(parts.guest, service)(error);
          }
        },
        readGuest: (row) => observeGuest(target, row),
      }),
    restartService: async (target, service, rights) => {
      await runtime
        .sendToAgent(
          target,
          async (dial) => {
            const nonRoot = !(await rights.probeManage());

            if (nonRoot) {
              const listed = await parts.guest.list(dial);

              requireNotRoot(parts.guest, listed, service, 'restart');
            }

            await parts.guest.restart(dial, service, nonRoot);
          },
          'services',
        )
        .catch(makeAgentErrorHandler(parts.guest, service));
    },
  };
}

async function listServiceNames(
  guest: ServiceCalls,
  dial: AgentDial,
  request: Readonly<ServiceLogsRequest>,
): Promise<string[]> {
  if (request.service !== undefined) {
    return [request.service];
  }

  const listed = await guest.list(dial);

  return listed.services.map((entry) => entry.name);
}

interface LogStreamOptions {
  readonly request: Readonly<ServiceLogsRequest>;
  readonly cursors: ReadonlyMap<string, LogCursor>;
}

async function openLogStreams(
  guest: ServiceCalls,
  dial: AgentDial,
  services: readonly string[],
  options: LogStreamOptions,
): Promise<NamedStream[]> {
  const request = options.request;
  const lines = countLinesPerService(request, services.length);
  const streams: NamedStream[] = [];

  try {
    for (const service of services) {
      const stream = await guest
        .logs(dial, {
          service,
          lines,
          follow: request.follow,
          cursor: options.cursors.get(service),
        })
        .catch(makeAgentErrorHandler(guest, service));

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

function makeAgentErrorHandler(guest: ServiceCalls, service: string): (error: unknown) => never {
  return (error) => {
    const failure = guest.findFailure(error);
    const data = { kind: 'service', name: service };

    throw match(failure)
      .with({ code: 'NO_SERVICE' }, () =>
        guest.buildFailure('NOT_FOUND', `service ${service} not found`, data),
      )
      .with({ code: 'SERVICE_EXISTS' }, () =>
        guest.buildFailure('CONFLICT', `service ${service} already exists`, data),
      )
      .with({ code: 'BAD_REQUEST' }, (bad) => guest.buildFailure('BAD_REQUEST', bad.detail))
      .with({ code: 'SERVICE_FORBIDDEN' }, (denied) =>
        guest.buildFailure('FORBIDDEN', denied.detail),
      )
      .with({ code: 'AGENT_OUTDATED' }, (old) => guest.buildFailure('AGENT_OUTDATED', old.message))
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
  let said: GuestRecord['state'] | null = null;
  let failures = 0;

  for (;;) {
    if (control.readStreams().length === 0) {
      const found = await context.runtime.readAgent(target, 'services').catch((error: unknown) => {
        if (signal.aborted) {
          return null;
        }

        return makeAgentErrorHandler(context.guest, '')(error);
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
        const services = await listServiceNames(context.guest, found.dial, request);

        await context.requireLive(target.caller);

        const streams = await openLogStreams(context.guest, found.dial, services, {
          request,
          cursors,
        });

        control.setStreams(streams);

        failures = 0;
      } catch (error) {
        // a credential that went ends the follow, with no retry
        if (hasErrorCode(error, 'UNAUTHORIZED') || hasErrorCode(error, 'FORBIDDEN')) {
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

function hasErrorCode(error: unknown, code: string): boolean {
  return isRecord(error) && error['code'] === code;
}
