import events from 'node:events';
import { connect, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { EXEC_PATH, TUNNEL_PATH } from '@impz/api';
import type { ServerWebSocket } from 'bun';
import type {
  DefinedFault,
  ExecRefusal,
  FailOptions,
  FaultHandle,
  RawFault,
  RecordedCall,
  RecordedRequest,
} from '../types';
import { buildFaultResponse } from './build-fault-response';
import { buildSystemAnswer } from './build-system-answer';
import { createFaultRules } from './fault-rules';
import type { FaultAction } from './fault-rules';
import { findProcedure } from './find-procedure';
import { createOpenGate } from './open-gate';
import { parseRpcInput } from './parse-rpc-input';

export interface FaultProxyOptions {
  readonly impdUrl: string;
  readonly version?: string;
  readonly features?: Readonly<Record<string, boolean>>;

  // what system.info reports, in place of impd's own answer
  readonly isEgressEnforced?: boolean;

  // awaited before an images/add reaches impd
  readonly prepareImageAdd?: () => Promise<void>;
}

export interface FaultProxy {
  readonly url: string;
  readonly calls: RecordedCall[];
  readonly requests: readonly RecordedRequest[];
  readonly fail: (
    target: string,
    answer: DefinedFault | RawFault,
    options?: FailOptions,
  ) => FaultHandle;
  readonly stall: (target: string) => FaultHandle;
  readonly clearFaults: () => void;
  readonly dropConnections: () => void;
  readonly freeze: () => void;
  readonly thaw: () => void;
  readonly refuseExec: (error: ExecRefusal) => void;
  readonly closeTunnels: (code: number, reason: string) => void;
}

// a record whose body the proxy fills as it reads it
type PendingRecord = Omit<RecordedRequest, 'body'> & { body: string };

type UpstreamEvent =
  | { readonly kind: 'message'; readonly data: string | ArrayBuffer }
  | { readonly kind: 'close'; readonly code: number; readonly reason: string };

interface SocketData {
  readonly pathname: string;
  readonly refusal: ExecRefusal | null;
  upstream: WebSocket | null;

  // what impd sent after it accepted the socket and before the client's socket was open
  readonly early: UpstreamEvent[];
  relay: ((event: UpstreamEvent) => void) | null;
}

// one client connection to the TCP front and its connection on to the server
interface FrontLink {
  readonly client: Socket;
  readonly back: Socket;
  isWebSocket: boolean;
}

// a request the proxy has taken and not yet finished answering
interface Flight {
  readonly upstream: AbortController;
  readonly drop: PromiseWithResolvers<Response>;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
}

const SYSTEM_PROCEDURES = new Set(['system/info', 'system/features']);

// headers that belong to one hop or to the WebSocket handshake, which each side makes for itself
const HANDSHAKE_HEADERS = new Set([
  'host',
  'connection',
  'upgrade',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-protocol',
]);

const NORMAL_CLOSE = 1000;

export async function startFaultProxy(
  stack: Readonly<AsyncDisposableStack>,
  options: Readonly<FaultProxyOptions>,
): Promise<FaultProxy> {
  const rules = createFaultRules();
  const gate = createOpenGate();
  const calls: RecordedCall[] = [];
  const requests: PendingRecord[] = [];

  const recordRequest = (request: Request): PendingRecord => {
    const record: PendingRecord = {
      method: request.method,
      path: new URL(request.url).pathname,
      authorization: request.headers.get('authorization'),
      body: '',
    };

    requests.push(record);

    return record;
  };

  const flights = new Set<Flight>();
  const sockets = new Set<ServerWebSocket<SocketData>>();
  const clientSockets = new Set<Socket>();

  // each link by the local port of its connection to the server, which the server sees as the peer
  const frontLinks = new Map<number, FrontLink>();

  const freezeState = { isFrozen: false };
  const execRefusals: ExecRefusal[] = [];

  const relayRequest = async (request: Request, flight: Flight): Promise<Response> => {
    const url = new URL(request.url);

    const procedure = findProcedure(url.pathname);
    const record = recordRequest(request);

    // an oRPC call's body is read whole, so the proxy can decode its input; any other body streams
    const bytes = procedure === null ? null : await request.arrayBuffer();
    const buffered = bytes === null ? null : new Uint8Array(bytes);
    const input = readInput(request, buffered);

    if (buffered !== null) {
      record.body = new TextDecoder().decode(buffered);
    }

    if (procedure !== null) {
      calls.push({ procedure, input, authorization: record.authorization });
    }

    const targets = procedure === null ? [url.pathname] : [url.pathname, procedure];
    const action = rules.take(targets, input);

    if (action !== null) {
      if (buffered === null) {
        record.body = await request.text();
      }

      return answerFault(action);
    }

    await gate.wait();

    if (procedure === 'images/add') {
      await options.prepareImageAdd?.();
    }

    const headers = new Headers(request.headers);

    headers.delete('host');

    const body = buffered ?? recordBody(request.body, record);
    const hasBody = body !== null && (!(body instanceof Uint8Array) || body.byteLength > 0);

    const target = new URL(`${url.pathname}${url.search}`, options.impdUrl);

    const upstream = await fetch(target, {
      method: request.method,
      headers,
      redirect: 'manual',
      signal: flight.upstream.signal,
      ...(hasBody && { body }),
    });

    const answerHeaders = new Headers(upstream.headers);

    // the fetch has decoded the body, so its length and encoding no longer describe it
    answerHeaders.delete('content-encoding');
    answerHeaders.delete('content-length');

    const isSystemAnswer =
      procedure !== null &&
      SYSTEM_PROCEDURES.has(procedure) &&
      upstream.ok &&
      (options.version !== undefined ||
        options.features !== undefined ||
        options.isEgressEnforced !== undefined);

    if (isSystemAnswer) {
      const answer = await upstream.text();

      return new Response(buildSystemAnswer(answer, options), {
        status: upstream.status,
        headers: [...answerHeaders],
      });
    }

    const source = upstream.body?.getReader();

    if (source === undefined) {
      return new Response(null, { status: upstream.status, headers: [...answerHeaders] });
    }

    const relayed = new ReadableStream<Uint8Array>({
      start: (controller) => {
        flight.controller = controller;
      },
      pull: async (controller) => {
        const chunk: { done: true; value?: undefined } | { done: false; value: Uint8Array } =
          await source.read();

        await gate.wait();

        if (chunk.done) {
          flights.delete(flight);
          controller.close();
        } else {
          controller.enqueue(chunk.value);
        }
      },
      cancel: async (reason) => {
        flights.delete(flight);
        flight.upstream.abort();

        await source.cancel(reason);
      },
    });

    return new Response(relayed, { status: upstream.status, headers: [...answerHeaders] });
  };

  const answerFault = async (action: Readonly<FaultAction>): Promise<Response> => {
    if (action.kind === 'stall') {
      return new Promise<Response>(() => {});
    }

    await gate.wait();

    return buildFaultResponse(action.answer);
  };

  const answerRequest = async (request: Request, flight: Flight): Promise<Response> => {
    try {
      return await relayRequest(request, flight);
    } catch (error) {
      return new Response(`the fault proxy failed to reach impd: ${String(error)}`, {
        status: 502,
        headers: { connection: 'close' },
      });
    }
  };

  const takeRequest = (request: Request): Promise<Response> => {
    const flight: Flight = {
      upstream: new AbortController(),
      drop: Promise.withResolvers<Response>(),
      controller: null,
    };

    flights.add(flight);

    request.signal.addEventListener('abort', () => {
      flights.delete(flight);
      flight.upstream.abort();
    });

    return Promise.race([answerRequest(request, flight), flight.drop.promise]);
  };

  const handleRequest = async (
    request: Request,
    server: Bun.Server<SocketData>,
  ): Promise<Response | undefined> => {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return takeRequest(request);
    }

    const url = new URL(request.url);

    recordRequest(request);

    const action = rules.take([url.pathname], undefined);

    if (action !== null) {
      return answerFault(action);
    }

    const headers: Record<string, string> = {};

    for (const [name, value] of request.headers) {
      if (!HANDSHAKE_HEADERS.has(name)) {
        headers[name] = value;
      }
    }

    await gate.wait();

    const refusal = url.pathname === EXEC_PATH ? (execRefusals.shift() ?? null) : null;

    const data: SocketData = {
      pathname: url.pathname,
      refusal,
      upstream: null,
      early: [],
      relay: null,
    };

    // impd decides whether the socket opens, so a refused handshake never opens it for the client
    if (refusal === null && !(await connectUpstream(data, url, headers))) {
      return new Response('impd refused the socket', {
        status: 502,
        headers: { connection: 'close' },
      });
    }

    // the server no longer knows the peer of a request it has upgraded
    const link = frontLinks.get(server.requestIP(request)?.port ?? 0);

    if (!server.upgrade(request, { data })) {
      return new Response('upgrade failed', { status: 400 });
    }

    if (link !== undefined) {
      link.isWebSocket = true;

      if (freezeState.isFrozen) {
        pauseFrontLink(link);
      }
    }

    return undefined;
  };

  const connectUpstream = (
    data: SocketData,
    url: URL,
    headers: Readonly<Record<string, string>>,
  ): Promise<boolean> => {
    const target = new URL(`${url.pathname}${url.search}`, options.impdUrl);

    target.protocol = 'ws:';

    const upstream = new WebSocket(target.href, { headers });

    upstream.binaryType = 'arraybuffer';

    const opened = Promise.withResolvers<boolean>();

    const emit = (event: UpstreamEvent): void => {
      if (data.relay === null) {
        data.early.push(event);
      } else {
        data.relay(event);
      }
    };

    upstream.addEventListener('open', () => {
      data.upstream = upstream;

      opened.resolve(true);
    });

    upstream.addEventListener('error', () => {
      opened.resolve(false);
    });

    upstream.addEventListener('message', (event) => {
      const received: unknown = event.data;

      if (typeof received === 'string' || received instanceof ArrayBuffer) {
        emit({ kind: 'message', data: received });
      }
    });

    upstream.addEventListener('close', (event) => {
      opened.resolve(false);

      emit({ kind: 'close', code: event.code, reason: event.reason });
    });

    return opened.promise;
  };

  const relayUpstream = (ws: ServerWebSocket<SocketData>, event: UpstreamEvent): void => {
    gate.pass(() => {
      if (!sockets.has(ws)) {
        return;
      }

      if (event.kind === 'message') {
        ws.send(event.data);
      } else {
        ws.close(pickCloseCode(event.code), event.reason);
      }
    });
  };

  const server = Bun.serve<SocketData>({
    hostname: '127.0.0.1',
    port: 0,
    fetch: handleRequest,
    websocket: {
      open: (ws) => {
        sockets.add(ws);

        const refusal = ws.data.refusal;

        if (refusal === null) {
          ws.data.relay = (event) => {
            relayUpstream(ws, event);
          };

          for (const event of ws.data.early.splice(0)) {
            relayUpstream(ws, event);
          }

          return;
        }

        gate.pass(() => {
          ws.send(JSON.stringify({ type: 'error', ...refusal }));
          ws.close(NORMAL_CLOSE);
        });
      },
      message: (ws, message) => {
        gate.pass(() => {
          const upstream = ws.data.upstream;

          if (upstream?.readyState === WebSocket.OPEN) {
            upstream.send(message);
          }
        });
      },
      close: (ws, code, reason) => {
        sockets.delete(ws);

        gate.pass(() => {
          ws.data.upstream?.close(pickCloseCode(code), reason);
        });
      },
    },
    error: (error) => new Response(String(error), { status: 500 }),
  });

  // Bun gives a handler no handle on the socket of a kept-alive connection, so a TCP front
  // owns every client socket and relays bytes to the server unchanged
  const front = createServer((client) => {
    const back = connect({ host: '127.0.0.1', port: Number(server.url.port) });
    const link: FrontLink = { client, back, isWebSocket: false };

    back.once('connect', () => {
      const port = back.localPort;

      if (port === undefined) {
        return;
      }

      frontLinks.set(port, link);

      back.once('close', () => {
        frontLinks.delete(port);
      });
    });

    clientSockets.add(client);
    client.pipe(back);
    back.pipe(client);
    client.on('error', () => {});
    back.on('error', () => {});

    client.on('close', () => {
      clientSockets.delete(client);
      back.destroy();
    });

    back.on('close', () => {
      client.destroy();
    });
  });

  await events.once(front.listen(0, '127.0.0.1'), 'listening');

  const frontAddress = front.address();

  if (frontAddress === null || typeof frontAddress === 'string') {
    throw new TypeError('the fault proxy front has no TCP port');
  }

  stack.defer(async () => {
    for (const client of clientSockets) {
      client.destroy();
    }

    front.close();

    for (const ws of sockets) {
      ws.data.upstream?.close();
    }

    await server.stop(true);
  });

  return {
    url: `http://127.0.0.1:${String(frontAddress.port)}`,
    calls,
    requests,
    fail: (target, answer, failOptions) =>
      rules.add(target, { kind: 'answer', answer }, failOptions),
    stall: (target) => rules.add(target, { kind: 'stall' }),
    clearFaults: () => {
      rules.clear();
    },
    dropConnections: () => {
      for (const client of clientSockets) {
        client.destroy();
      }

      for (const ws of sockets) {
        ws.data.upstream?.close();
        ws.terminate();
      }

      for (const flight of flights) {
        flight.upstream.abort();

        // a response that Bun cannot send ends the socket with no answer
        flight.drop.resolve(Response.error());
        flight.controller?.error('the fault proxy dropped the connection');
      }

      flights.clear();
    },
    freeze: () => {
      gate.close();

      freezeState.isFrozen = true;

      // Bun answers a client's ping itself, so a socket's bytes wait at the front, before Bun
      for (const link of frontLinks.values()) {
        if (link.isWebSocket) {
          pauseFrontLink(link);
        }
      }
    },
    thaw: () => {
      if (!freezeState.isFrozen) {
        return;
      }

      freezeState.isFrozen = false;

      gate.open();

      for (const link of frontLinks.values()) {
        if (link.isWebSocket) {
          resumeFrontLink(link);
        }
      }
    },
    refuseExec: (error) => {
      execRefusals.push(error);
    },
    closeTunnels: (code, reason) => {
      for (const ws of sockets) {
        if (ws.data.pathname === TUNNEL_PATH) {
          ws.data.upstream?.close();
          ws.close(code, reason);
        }
      }
    },
  };
}

function readInput(request: Request, buffered: Uint8Array | null): unknown {
  return buffered === null
    ? undefined
    : parseRpcInput(request.headers.get('content-type'), buffered);
}

// the body unchanged, with each chunk's text added to the record as it passes
function recordBody(
  body: ReadableStream<Uint8Array> | null,
  record: PendingRecord,
): ReadableStream<Uint8Array> | null {
  if (body === null) {
    return null;
  }

  const decoder = new TextDecoder();

  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        record.body += decoder.decode(chunk, { stream: true });

        controller.enqueue(chunk);
      },
    }),
  );
}

// a stream with no pipe left stops reading, so its bytes wait in the socket until the next pipe
function pauseFrontLink(link: Readonly<FrontLink>): void {
  link.client.unpipe(link.back);
  link.back.unpipe(link.client);
}

const UPSTREAM_FAILED_CLOSE = 1011;

// 1005, 1006 and 1015 mark a missing or failed close and never go on the wire
function pickCloseCode(code: number): number {
  return code === 1005 || code === 1006 || code === 1015 ? UPSTREAM_FAILED_CLOSE : code;
}

function resumeFrontLink(link: Readonly<FrontLink>): void {
  link.client.pipe(link.back);
  link.back.pipe(link.client);
}
