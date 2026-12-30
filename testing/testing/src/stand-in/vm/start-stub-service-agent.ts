import type { Socket } from 'node:net';
import { create, toJson } from '@bufbuild/protobuf';
import {
  ErrorResponseSchema,
  FRAME_TYPES,
  LogCursorSchema,
  OKSchema,
  RequestSchema,
  ServiceStatusSchema,
  ServicesListSchema,
  decodeMessageFrame,
  encodeFrame,
  encodeJsonFrame,
  encodeMessageFrame,
} from '@impz/agent-protocol';
import type { Request, ServiceDef, ServiceStatus } from '@impz/agent-protocol';
import { startStubAgent } from './start-stub-agent';

const IMAGE_USER = 'dev';
const MAX_LOG_LINES = 100_000;

interface Follow {
  readonly service: string;
  readonly socket: Socket;
  isClosed: boolean;
}

interface StubServiceAgentOptions {
  readonly knowsServices: boolean;
  readonly imageUser?: string;

  readonly stack?: Readonly<AsyncDisposableStack>;
}

export async function startStubServiceAgent(
  vsockPath: string,
  options: Readonly<StubServiceAgentOptions>,
) {
  const services: ServiceStatus[] = [];
  const imageUser = options.imageUser ?? IMAGE_USER;
  const requests: Request[] = [];

  const logs = new Map<string, Buffer>();
  const prepared = new Map<string, string>();

  const follows: Follow[] = [];
  const failing = { logs: false, list: false, reconcile: new Set<string>() };
  const mutation: { cut: 'before' | 'after' | null } = { cut: null };
  const reconciliationHold: { capture?: (reply: () => void) => void } = {};
  const listHold: { capture?: (reply: () => void) => void } = {};
  const pids = { next: 40 };

  const allocatePid = (): number => {
    const pid = pids.next;

    pids.next += 1;

    return pid;
  };

  const toService = (def: ServiceDef): ServiceStatus =>
    create(ServiceStatusSchema, {
      name: def.name ?? '',
      state: 'running',
      pid: allocatePid(),
      restarts: 0,
      ...(options.knowsServices && {
        def: { ...def, restart: def.restart ?? 'always', source: 'api' },
        root: (def.user ?? imageUser) === 'root',
      }),
    });

  const handleLogs = (socket: Socket, request: Request): void => {
    const service = request.service ?? '';
    const log = logs.get(service) ?? Buffer.alloc(0);
    const lines = request.lines ?? 0;

    if (lines < 0 || lines > MAX_LOG_LINES) {
      sendError(socket, 'BAD_REQUEST', 'lines: want 0 to 100000');

      return;
    }

    if (failing.logs) {
      sendError(socket, 'INTERNAL', 'the log could not be read');

      return;
    }

    const from = getLogStart(log, request);

    socket.write(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));

    if (from < log.length) {
      sendLog(socket, log.subarray(from), log.length);
    }

    if (request.follow !== true) {
      socket.end(encodeFrame(FRAME_TYPES.stdoutEof));

      return;
    }

    const follow: Follow = { service, socket, isClosed: false };

    follows.push(follow);

    socket.on('close', () => {
      follow.isClosed = true;
    });
  };

  const handleAdd = (socket: Socket, request: Request, cutReply: boolean): void => {
    const def = request.def;

    if (def === undefined || def.argv[0] === 'bad') {
      sendError(socket, 'BAD_REQUEST', 'argv is bad');

      return;
    }

    const taken = services.findIndex((service) => service.name === def.name);

    if (taken !== -1 && request.replace !== true) {
      sendError(socket, 'SERVICE_EXISTS', `service ${def.name} exists`);

      return;
    }

    const at = taken === -1 ? services.length : taken;

    services.splice(at, 1, toService({ ...def, addressAttempt: request.serviceAttempt }));

    endMutation(socket, cutReply);
  };

  const handleChange = (socket: Socket, request: Request, cutReply: boolean): void => {
    const name = request.service ?? '';
    const index = services.findIndex((service) => service.name === name);
    const service = services[index];

    if (service === undefined) {
      sendError(socket, 'NO_SERVICE', `no service ${name}`);

      return;
    }

    if (request.op === 'services.remove' || request.op === 'services.remove-checked') {
      services.splice(index, 1);
    } else {
      const { lastExit: _lastExit, ...kept } = service;

      services.splice(index, 1, { ...kept, state: 'running', pid: allocatePid(), restarts: 0 });
    }

    endMutation(socket, cutReply);
  };

  const handleMutation = (socket: Socket, request: Request): void => {
    const cut = mutation.cut;

    mutation.cut = null;

    const name = request.def?.name ?? request.service ?? '';

    if (cut === 'before') {
      socket.end();

      return;
    }

    if (request.serviceAttempt !== undefined) {
      if (prepared.get(name) !== request.serviceAttempt) {
        sendError(socket, 'BAD_REQUEST', 'service attempt is no longer prepared');

        return;
      }

      prepared.delete(name);
    }

    if (request.op === 'services.add' || request.op === 'services.add-checked') {
      handleAdd(socket, request, cut === 'after');
    } else {
      handleChange(socket, request, cut === 'after');
    }
  };

  const handleRequest = (socket: Socket, request: Request): void => {
    requests.push(request);

    const name = request.service ?? '';
    const isKnown = services.some((service) => service.name === name) || logs.has(name);

    if (request.op === 'services.list' && failing.list) {
      sendError(socket, 'INTERNAL', 'the services could not be listed');
    } else if (request.op === 'services.list' && options.knowsServices) {
      const frame = encodeMessageFrame(FRAME_TYPES.response, ServicesListSchema, {
        services: services.toSorted((left, right) => (left.name < right.name ? -1 : 1)),
        imageUser,
      });

      const capture = listHold.capture;

      delete listHold.capture;

      if (capture === undefined) {
        socket.end(frame);
      } else {
        capture(() => {
          socket.end(frame);
        });
      }
    } else if (request.op === 'services.list') {
      // An agent from before the services API writes no image_user, a field the schema marks
      // implicit, so this answer cannot go through the schema's encoder.
      const listed = services
        .toSorted((left, right) => (left.name < right.name ? -1 : 1))
        .map((service) =>
          toJson(ServiceStatusSchema, service, {
            useProtoFieldName: true,
            alwaysEmitImplicit: true,
          }),
        );

      socket.end(encodeJsonFrame(FRAME_TYPES.response, { services: listed }));
    } else if (!options.knowsServices) {
      sendError(socket, 'UNKNOWN_OP', `unknown op ${request.op}`);
    } else if (request.op === 'services.prepare') {
      prepared.set(name, request.serviceAttempt ?? '');

      endMutation(socket, false);
    } else if (request.op === 'services.reconcile') {
      if (failing.reconcile.has(name)) {
        sendError(socket, 'INTERNAL', 'the service definition could not be read');

        return;
      }

      if (prepared.get(name) === request.serviceAttempt) {
        prepared.delete(name);
      }

      const frame = encodeMessageFrame(FRAME_TYPES.response, ServicesListSchema, {
        services: services.filter((entry) => entry.name === name),
        imageUser,
      });

      const capture = reconciliationHold.capture;

      delete reconciliationHold.capture;

      if (capture === undefined) {
        socket.end(frame);
      } else {
        capture(() => {
          socket.end(frame);
        });
      }
    } else if (
      request.op === 'services.add' ||
      request.op === 'services.add-checked' ||
      request.op === 'services.remove' ||
      request.op === 'services.remove-checked' ||
      request.op === 'services.restart' ||
      request.op === 'services.restart-checked'
    ) {
      handleMutation(socket, request);
    } else if (request.op === 'services.logs' && !isKnown) {
      sendError(socket, 'NO_SERVICE', `no service ${name}`);
    } else if (request.op === 'services.logs') {
      handleLogs(socket, request);
    } else {
      sendError(socket, 'UNKNOWN_OP', `unknown op ${request.op}`);
    }
  };

  const closeWith = options.stack === undefined ? {} : { stack: options.stack };

  const agent = await startStubAgent(
    vsockPath,
    (socket, request, frames) => {
      if (frames.length === 1) {
        handleRequest(socket, decodeMessageFrame(RequestSchema, request));
      }
    },
    closeWith,
  );

  return {
    services,
    requests,
    follows,
    failing,
    cutNextMutation: (when: 'before' | 'after') => {
      mutation.cut = when;
    },
    holdNextList: () => {
      const held = Promise.withResolvers<() => void>();

      listHold.capture = held.resolve;

      return held.promise;
    },
    holdNextReconciliation: () => {
      const held = Promise.withResolvers<() => void>();

      reconciliationHold.capture = held.resolve;

      return held.promise;
    },
    close: agent.close,

    writeLog: (service: string, text: string | Uint8Array): void => {
      const data = typeof text === 'string' ? new TextEncoder().encode(text) : text;
      const log = Buffer.concat([logs.get(service) ?? Buffer.alloc(0), data]);

      logs.set(service, log);

      for (const follow of follows) {
        if (follow.service === service && !follow.isClosed) {
          sendLog(follow.socket, data, log.length);
        }
      }
    },

    stopFollows: (): void => {
      for (const follow of follows) {
        follow.socket.destroy();
      }
    },
  };
}

function sendError(socket: Socket, code: string, message: string): void {
  socket.end(
    encodeMessageFrame(FRAME_TYPES.response, ErrorResponseSchema, { error: { code, message } }),
  );
}

const LOG_INODE = 7;

function getLogStart(log: Buffer, request: Request): number {
  if (request.cursor === undefined) {
    return getLastLinesStartOffset(log, request.lines ?? 0);
  }

  const cursor = request.cursor;

  return cursor.inode === LOG_INODE && cursor.offset <= log.length ? cursor.offset : 0;
}

const NEWLINE = 0x0a;

function getLastLinesStartOffset(log: Buffer, count: number): number {
  if (count === 0) {
    return log.length;
  }

  const body = log.at(-1) === NEWLINE ? log.length - 1 : log.length;
  let found = 0;

  for (let at = body - 1; at >= 0; at -= 1) {
    if (log[at] === NEWLINE) {
      found += 1;

      if (found === count) {
        return at + 1;
      }
    }
  }

  return 0;
}

function sendLog(socket: Socket, data: Uint8Array, end: number): void {
  socket.write(encodeFrame(FRAME_TYPES.stdout, data));

  socket.write(
    encodeMessageFrame(FRAME_TYPES.cursor, LogCursorSchema, { inode: LOG_INODE, offset: end }),
  );
}

function endMutation(socket: Socket, cutReply: boolean): void {
  if (cutReply) {
    socket.end();
  } else {
    socket.end(encodeMessageFrame(FRAME_TYPES.response, OKSchema, { ok: true }));
  }
}
