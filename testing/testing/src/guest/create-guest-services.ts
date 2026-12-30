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

const IMAGE_USER = 'dev';

export function createGuestServices(options: GuestServicesOptions): GuestServices {
  const definitions = new Map<string, Definition>();
  const prepared = new Map<string, string>();
  const logs = new Map<string, ServiceLog>();
  const services = new Map<string, ReturnType<typeof startService>>();

  const start = (def: Definition): void => {
    const log = logs.get(def.name) ?? createGuestServiceLog(logs.size + 1);

    logs.set(def.name, log);
    services.get(def.name)?.stop();
    services.set(def.name, startService(options, def, log));
  };

  const takeAttempt = (socket: Socket, name: string, attempt: string): boolean => {
    if (attempt === '') {
      return true;
    }

    if (prepared.get(name) !== attempt) {
      sendError(socket, 'BAD_REQUEST', 'service attempt is no longer prepared');

      return false;
    }

    prepared.delete(name);

    return true;
  };

  const add = (socket: Socket, request: Request): void => {
    const def = request.def;

    if (def === undefined) {
      sendError(socket, 'BAD_REQUEST', 'def is required');

      return;
    }

    const name = def.name ?? '';
    const restart = def.restart === '' ? 'always' : (def.restart ?? 'always');
    const old = definitions.get(name);
    const checked = request.op === 'services.add-checked';
    const attempt = checked ? (request.serviceAttempt ?? '') : '';
    const nonRoot = checked && request.serviceNonRoot === true;

    if (!SERVICE_NAME_PATTERN.test(name)) {
      sendBadName(socket, name);

      return;
    }

    if (def.argv.length === 0) {
      sendError(socket, 'BAD_REQUEST', 'argv is empty');

      return;
    }

    if (!ServiceRestartSchema.safeParse(restart).success) {
      sendError(socket, 'BAD_REQUEST', `restart "${restart}": want always, on-failure or never`);

      return;
    }

    if (!takeAttempt(socket, name, attempt)) {
      return;
    }

    if (old !== undefined && request.replace !== true) {
      sendError(socket, 'SERVICE_EXISTS', `service ${name} exists`);
    } else if (
      nonRoot &&
      (isRoot(pickServiceUser(def)) ||
        (def.user !== undefined && def.user !== '' && def.user !== IMAGE_USER) ||
        (old !== undefined && isRoot(pickServiceUser(old))))
    ) {
      sendError(socket, 'SERVICE_FORBIDDEN', `managing service ${name} needs manage`);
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
      sendOK(socket);
    }
  };

  const change = (socket: Socket, request: Request): void => {
    const name = request.service ?? '';
    const def = definitions.get(name);
    const checkedRemove = request.op === 'services.remove-checked';
    const checked = checkedRemove || request.op === 'services.restart-checked';
    const attempt = checkedRemove ? (request.serviceAttempt ?? '') : '';

    if (!SERVICE_NAME_PATTERN.test(name)) {
      sendBadName(socket, name);

      return;
    }

    if (!takeAttempt(socket, name, attempt)) {
      return;
    }

    if (
      checked &&
      request.serviceNonRoot === true &&
      (def === undefined || isRoot(pickServiceUser(def)))
    ) {
      sendError(socket, 'SERVICE_FORBIDDEN', `managing service ${name} needs manage`);
    } else if (def === undefined) {
      sendError(socket, 'NO_SERVICE', `no service ${name}`);
    } else {
      if (request.op === 'services.remove' || request.op === 'services.remove-checked') {
        services.get(name)?.stop();
        services.delete(name);
        definitions.delete(name);
      } else {
        start(def);
      }

      sendOK(socket);
    }
  };

  const openLog = (socket: Socket, request: Request): void => {
    const name = request.service ?? '';
    const log = logs.get(name);
    const lines = request.lines ?? 0;

    if (lines < 0 || lines > SERVICE_LOG_MAX_LINES) {
      sendError(socket, 'BAD_REQUEST', `lines: want 0 to ${SERVICE_LOG_MAX_LINES}`);
    } else if (log === undefined) {
      sendError(socket, 'NO_SERVICE', `no service ${name}`);
    } else {
      log.open(socket, request);
    }
  };

  return {
    handleRequest: (socket, request) => {
      match(request.op)
        .with('services.list', () => {
          const listed = [...services.entries()]
            .toSorted(([left], [right]) => (left < right ? -1 : 1))
            .map(([, service]) => service.readStatus());

          socket.end(
            encodeMessageFrame(FRAME_TYPES.response, ServicesListSchema, {
              services: listed,
              imageUser: IMAGE_USER,
            }),
          );
        })
        .with('services.prepare', 'services.reconcile', (op) => {
          const name = request.service ?? '';
          const attempt = request.serviceAttempt ?? '';

          if (!SERVICE_NAME_PATTERN.test(name)) {
            sendBadName(socket, name);

            return;
          }

          if (attempt === '') {
            sendError(socket, 'BAD_REQUEST', 'service_attempt is required');

            return;
          }

          if (op === 'services.prepare') {
            prepared.set(name, attempt);

            sendOK(socket);

            return;
          }

          if (prepared.get(name) === attempt) {
            prepared.delete(name);
          }

          const def = definitions.get(name);

          socket.end(
            encodeMessageFrame(FRAME_TYPES.response, ServicesListSchema, {
              services:
                def === undefined ? [] : [{ name, def: { addressAttempt: def.addressAttempt } }],
            }),
          );
        })
        .with('services.add', 'services.add-checked', () => {
          add(socket, request);
        })
        .with(
          'services.remove',
          'services.restart',
          'services.remove-checked',
          'services.restart-checked',
          () => {
            change(socket, request);
          },
        )
        .with('services.logs', () => {
          openLog(socket, request);
        })
        .otherwise(() => {
          sendError(socket, 'UNKNOWN_OP', `unknown op ${request.op}`);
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

function startService(options: GuestServicesOptions, def: Definition, log: ServiceLog) {
  const user = pickServiceUser(def);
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
        user,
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
      root: isRoot(user),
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

function pickServiceUser(def: Readonly<ServiceDef>): string {
  return def.user === '' ? IMAGE_USER : (def.user ?? IMAGE_USER);
}

function isRoot(spec: string): boolean {
  const [user = '', group, extra] = spec.split(':');

  if (
    extra !== undefined ||
    (group !== undefined && group !== 'root' && group !== IMAGE_USER && !isAccountID(group))
  ) {
    return true;
  }

  return user !== IMAGE_USER && (!isAccountID(user) || Number(user) === 0);
}

function isAccountID(value: string): boolean {
  return /^\d+$/u.test(value) && Number(value) <= 2_147_483_647;
}

function sendError(socket: Socket, code: AgentErrorCode, message: string): void {
  socket.end(
    encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, { error: { code, message } }),
  );
}

function sendBadName(socket: Socket, name: string): void {
  sendError(
    socket,
    'BAD_REQUEST',
    `name ${name}: want a lowercase letter or digit, then up to 62 of a-z 0-9 -`,
  );
}

function sendOK(socket: Socket): void {
  socket.end(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
}
