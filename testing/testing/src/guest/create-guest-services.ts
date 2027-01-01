import type { Socket } from 'node:net';
import { create } from '@bufbuild/protobuf';
import type { MessageInitShape } from '@bufbuild/protobuf';
import {
  ErrorResponseSchema,
  FRAME_TYPES,
  OKSchema,
  RequestSchema,
  ServicesListSchema,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type {
  AgentErrorCode,
  Request,
  ServiceDef,
  ServiceStatusSchema,
} from '@impz/agent-protocol';
import { SERVICE_LOG_MAX_LINES, SERVICE_NAME_PATTERN, ServiceRestartSchema } from '@impz/api';
import type { Clock } from '@zgeoff/std';
import { match } from 'ts-pattern';
import type { TestExecHandler } from '../types';
import { createGuestServiceLog } from './create-guest-service-log';
import { startGuestProcess } from './start-guest-process';
import type { GuestExit, GuestProcess } from './start-guest-process';

interface GuestServicesOptions {
  readonly imp: string;
  readonly handler: TestExecHandler | undefined;
  readonly allocatePid: () => number;
  readonly reportError: (error: unknown) => void;
  readonly clock: Pick<Clock, 'now' | 'schedule'>;

  // the user that the image names, whom a service runs as when it names none
  readonly imageUser?: string | undefined;

  // sends the answer to each op but services.logs; with none, the guest sends it at once
  readonly sendAnswer?: ((socket: Socket, request: Request, frame: Uint8Array) => void) | undefined;
}

type ServiceLog = ReturnType<typeof createGuestServiceLog>;

type Definition = ServiceDef & { readonly name: string; readonly restart: string };

export interface GuestServicesSnapshot {
  readonly definitions: readonly Definition[];
  readonly logs: readonly (readonly [string, ReturnType<ServiceLog['snapshot']>])[];
}

export interface GuestServices {
  readonly handleRequest: (socket: Socket, request: Request) => void;
  readonly start: () => void;
  readonly stop: () => void;
  readonly sleep: () => void;
  readonly wake: () => void;
  readonly snapshot: () => GuestServicesSnapshot;
  readonly restore: (snapshot: GuestServicesSnapshot | undefined) => void;
}

type SendFrame = (frame: Uint8Array) => void;

const IMAGE_USER = 'dev';

export function createGuestServices(options: GuestServicesOptions): GuestServices {
  const imageUser = options.imageUser ?? IMAGE_USER;

  const definitions = new Map<string, Definition>();
  const prepared = new Map<string, string>();
  const logs = new Map<string, ServiceLog>();
  const services = new Map<string, ReturnType<typeof startService>>();

  const start = (def: Definition): void => {
    const log = logs.get(def.name) ?? createGuestServiceLog(logs.size + 1);

    logs.set(def.name, log);
    services.get(def.name)?.stop();
    services.set(def.name, startService({ ...options, imageUser }, def, log));
  };

  const takeAttempt = (send: SendFrame, name: string, attempt: string): boolean => {
    if (attempt === '') {
      return true;
    }

    if (prepared.get(name) !== attempt) {
      sendError(send, 'BAD_REQUEST', 'service attempt is no longer prepared');

      return false;
    }

    prepared.delete(name);

    return true;
  };

  const add = (send: SendFrame, request: Request): void => {
    const def = request.def;

    if (def === undefined) {
      sendError(send, 'BAD_REQUEST', 'def is required');

      return;
    }

    const name = def.name ?? '';
    const restart = def.restart === '' ? 'always' : (def.restart ?? 'always');
    const old = definitions.get(name);
    const checked = request.op === 'services.add-checked';
    const attempt = checked ? (request.serviceAttempt ?? '') : '';
    const nonRoot = checked && request.serviceNonRoot === true;

    if (!SERVICE_NAME_PATTERN.test(name)) {
      sendBadName(send, name);

      return;
    }

    if (def.argv.length === 0) {
      sendError(send, 'BAD_REQUEST', 'argv is empty');

      return;
    }

    if (!ServiceRestartSchema.safeParse(restart).success) {
      sendError(send, 'BAD_REQUEST', `restart "${restart}": want always, on-failure or never`);

      return;
    }

    if (!takeAttempt(send, name, attempt)) {
      return;
    }

    if (old !== undefined && request.replace !== true) {
      sendError(send, 'SERVICE_EXISTS', `service ${name} exists`);
    } else if (
      nonRoot &&
      (isRoot(def.user, imageUser) ||
        (def.user !== undefined && def.user !== '' && def.user !== imageUser) ||
        (old !== undefined && isRoot(old.user, imageUser)))
    ) {
      sendError(send, 'SERVICE_FORBIDDEN', `managing service ${name} needs manage`);
    } else {
      const definition = {
        ...def,
        name,
        restart,
        source: 'api',
        addressAttempt: attempt === '' ? undefined : attempt,
        nonRoot: nonRoot ? true : undefined,
      };

      definitions.set(name, definition);

      start(definition);
      sendOK(send);
    }
  };

  const change = (send: SendFrame, request: Request): void => {
    const name = request.service ?? '';
    const def = definitions.get(name);
    const checkedRemove = request.op === 'services.remove-checked';
    const checked = checkedRemove || request.op === 'services.restart-checked';
    const attempt = checkedRemove ? (request.serviceAttempt ?? '') : '';

    if (!SERVICE_NAME_PATTERN.test(name)) {
      sendBadName(send, name);

      return;
    }

    if (!takeAttempt(send, name, attempt)) {
      return;
    }

    if (
      checked &&
      request.serviceNonRoot === true &&
      (def === undefined || isRoot(def.user, imageUser))
    ) {
      sendError(send, 'SERVICE_FORBIDDEN', `managing service ${name} needs manage`);
    } else if (def === undefined) {
      sendError(send, 'NO_SERVICE', `no service ${name}`);
    } else {
      if (request.op === 'services.remove' || request.op === 'services.remove-checked') {
        services.get(name)?.stop();
        services.delete(name);
        definitions.delete(name);
      } else {
        start(def);
      }

      sendOK(send);
    }
  };

  const openLog = (socket: Socket, send: SendFrame, request: Request): void => {
    const name = request.service ?? '';
    const log = logs.get(name);
    const lines = request.lines ?? 0;

    if (lines < 0 || lines > SERVICE_LOG_MAX_LINES) {
      sendError(send, 'BAD_REQUEST', `lines: want 0 to ${SERVICE_LOG_MAX_LINES}`);
    } else if (log === undefined) {
      sendError(send, 'NO_SERVICE', `no service ${name}`);
    } else {
      log.open(socket, request);
    }
  };

  return {
    handleRequest: (socket, request) => {
      const send = (frame: Uint8Array): void => {
        if (options.sendAnswer === undefined) {
          socket.end(frame);
        } else {
          options.sendAnswer(socket, request, frame);
        }
      };

      match(request.op)
        .with('services.list', () => {
          const listed = [...services.entries()]
            .toSorted(([left], [right]) => (left < right ? -1 : 1))
            .map(([, service]) => service.readStatus());

          send(
            encodeMessageFrame(FRAME_TYPES.response, ServicesListSchema, {
              services: listed,
              imageUser,
            }),
          );
        })
        .with('services.prepare', 'services.reconcile', (op) => {
          const name = request.service ?? '';
          const attempt = request.serviceAttempt ?? '';

          if (!SERVICE_NAME_PATTERN.test(name)) {
            sendBadName(send, name);

            return;
          }

          if (attempt === '') {
            sendError(send, 'BAD_REQUEST', 'service_attempt is required');

            return;
          }

          if (op === 'services.prepare') {
            prepared.set(name, attempt);

            sendOK(send);

            return;
          }

          if (prepared.get(name) === attempt) {
            prepared.delete(name);
          }

          const def = definitions.get(name);

          send(
            encodeMessageFrame(FRAME_TYPES.response, ServicesListSchema, {
              services:
                def === undefined ? [] : [{ name, def: { addressAttempt: def.addressAttempt } }],
            }),
          );
        })
        .with('services.add', 'services.add-checked', () => {
          add(send, request);
        })
        .with(
          'services.remove',
          'services.restart',
          'services.remove-checked',
          'services.restart-checked',
          () => {
            change(send, request);
          },
        )
        .with('services.logs', () => {
          openLog(socket, send, request);
        })
        .otherwise(() => {
          sendError(send, 'UNKNOWN_OP', `unknown op ${request.op}`);
        });
    },
    snapshot: () => ({
      definitions: structuredClone([...definitions.values()]),
      logs: [...logs].map(([name, log]) => [name, log.snapshot()] as const),
    }),
    restore: (snapshot) => {
      definitions.clear();
      logs.clear();
      prepared.clear();

      for (const def of snapshot?.definitions ?? []) {
        definitions.set(def.name, def);
      }

      for (const [name, log] of snapshot?.logs ?? []) {
        logs.set(name, createGuestServiceLog(logs.size + 1, log));
      }
    },
    sleep: () => {
      for (const service of services.values()) {
        service.sleep();
      }
    },
    wake: () => {
      for (const service of services.values()) {
        service.wake();
      }
    },
    start: () => {
      for (const def of definitions.values()) {
        start(def);
      }
    },
    stop: () => {
      for (const service of services.values()) {
        service.stop();
      }

      services.clear();

      for (const log of logs.values()) {
        log.close();
      }
    },
  };
}

const MIN_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 60_000;
const STABLE_AFTER_MS = 30_000;
const SIGTERM = 15;

interface ServiceOptions extends GuestServicesOptions {
  readonly imageUser: string;
}

function startService(options: ServiceOptions, def: Definition, log: ServiceLog) {
  const imageUser = options.imageUser;
  let process: GuestProcess | undefined;
  let cancelRetry: (() => void) | undefined;
  let retryAtMs: number | undefined;
  let asleepAtMs: number | undefined;
  let sleptMs = 0;
  let pid: number | undefined;
  let lastExit: GuestExit | undefined;
  let restarts = 0;
  let backoffMs = MIN_BACKOFF_MS;
  const readTime = (): number => (asleepAtMs ?? options.clock.now()) - sleptMs;

  const scheduleRetry = (): void => {
    if (asleepAtMs === undefined && retryAtMs !== undefined) {
      cancelRetry = options.clock.schedule(run, Math.max(0, retryAtMs - readTime()));
    }
  };

  const run = (): void => {
    cancelRetry = undefined;
    retryAtMs = undefined;
    pid = options.allocatePid();

    if (options.handler === undefined) {
      return;
    }

    const startedAtMs = readTime();

    const finish = (exit: GuestExit): void => {
      if (process !== active) {
        return;
      }

      process = undefined;

      active.end();

      pid = undefined;
      lastExit = exit;

      if (def.restart === 'never' || (def.restart === 'on-failure' && exit.code === 0)) {
        return;
      }

      const nowMs = readTime();

      if (nowMs - startedAtMs >= STABLE_AFTER_MS) {
        backoffMs = MIN_BACKOFF_MS;
      }

      restarts += 1;
      retryAtMs = nowMs + backoffMs;

      scheduleRetry();

      backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
    };

    const active = startGuestProcess({
      request: create(RequestSchema, {
        op: 'exec',
        argv: def.argv,
        env: def.env,
        cwd: def.cwd === '' ? '/' : (def.cwd ?? '/'),
        user: pickServiceUser(def.user, imageUser),
      }),
      imp: options.imp,
      handler: options.handler,
      killGraceMs: null,
      onOutput: (_, bytes) => {
        log.write(bytes);
      },
      onExit: finish,
      onDrop: () => {
        finish({ code: 1, signal: 0 });
      },
      onBroken: () => {
        finish({ code: 1, signal: 0 });
      },
      reportError: options.reportError,
    });

    process = active;

    active.readFrame({ type: FRAME_TYPES.stdinEof, payload: new Uint8Array() });
  };

  const getState = (): string => {
    if (pid !== undefined) {
      return 'running';
    }

    return retryAtMs === undefined ? 'exited' : 'backoff';
  };

  run();

  return {
    readStatus: (): MessageInitShape<typeof ServiceStatusSchema> => ({
      name: def.name,
      def,
      root: isRoot(def.user, imageUser),
      state: getState(),
      ...(pid !== undefined && { pid }),
      restarts,
      ...(lastExit !== undefined && { lastExit }),
    }),
    sleep: (): void => {
      asleepAtMs ??= options.clock.now();
      cancelRetry?.();
      cancelRetry = undefined;
    },
    wake: (): void => {
      if (asleepAtMs !== undefined) {
        sleptMs += options.clock.now() - asleepAtMs;
        asleepAtMs = undefined;

        scheduleRetry();
      }
    },
    stop: (): void => {
      const active = process;

      process = undefined;
      active?.signal(SIGTERM);
      active?.end();
      retryAtMs = undefined;
      cancelRetry?.();
    },
  };
}

function pickServiceUser(user: string | undefined, imageUser: string): string {
  return user === undefined || user === '' ? imageUser : user;
}

function isRoot(spec: string | undefined, imageUser: string): boolean {
  const [user = '', group, extra] = pickServiceUser(spec, imageUser).split(':');

  if (
    extra !== undefined ||
    (group !== undefined && group !== 'root' && group !== imageUser && !isAccountID(group))
  ) {
    return true;
  }

  return user === 'root' || Number(user) === 0 || (user !== imageUser && !isAccountID(user));
}

function isAccountID(value: string): boolean {
  return /^\d+$/u.test(value) && Number(value) <= 2_147_483_647;
}

function sendError(send: SendFrame, code: AgentErrorCode, message: string): void {
  send(encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, { error: { code, message } }));
}

function sendBadName(send: SendFrame, name: string): void {
  sendError(
    send,
    'BAD_REQUEST',
    `name ${name}: want a lowercase letter or digit, then up to 62 of a-z 0-9 -`,
  );
}

function sendOK(send: SendFrame): void {
  send(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
}
