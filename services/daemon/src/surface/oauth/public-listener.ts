import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { createPartRoutes } from '../../api/create-part-routes';
import { readRequestFacts } from '../../api/read-request-facts';
import type { SocketRoute } from '../../api/types';
import type { ImpdMcpAuth } from '../../features/sign-in/oauth/create-impd-mcp-auth';
import { createPublicApp } from '../../features/sign-in/oauth/create-public-app';
import type { PublicMcpConfig } from '../../features/sign-in/oauth/public-mcp-config';
import type { Principal } from '../../platform/caller/types';
import { getImpdLogger } from '../../platform/process/get-impd-logger';
import { startRealTimer } from '../../platform/process/start-real-timer';
import { tapStream } from '../../platform/process/tap-stream';
import { keepStreamVerified } from './keep-stream-verified';

const MAX_OPEN = 64;
const MAX_CONTROL = 16;
const MAX_CONTROL_BYTES = 4 * 1024;

// A JSON-RPC message carries a file write's content, 4 MiB as text.
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const IDLE_TIMEOUT_S = 30;

// An access token lives 15 minutes, so an open stream checks its token again before then.
const REVERIFY_MS = 10 * 60_000;

export interface PublicMcpTransport {
  readonly respond: (request: Request, principal: Readonly<Principal>) => Promise<Response>;
  readonly close: () => Promise<void>;

  // Settles when the tool call ends, which neither a dropped stream nor an aborted request
  // hastens.
  readonly readCallEnd: (response: Response) => Promise<void> | null;
}

export interface PublicListenerDeps {
  readonly config: PublicMcpConfig;
  readonly oauth: Pick<ImpdMcpAuth, 'server' | 'readCaller'>;
  readonly mcp: PublicMcpTransport;
  readonly routes?: ReturnType<typeof createPartRoutes>;

  // how often an open MCP stream checks its access token again
  readonly reverifyMs?: number;
}

type PublicServer = Pick<Bun.Server<PublicSocket>, 'timeout' | 'requestIP'>;

interface PublicSocket {
  readonly request: Request;
  readonly route: SocketRoute;
  readonly address: string | null;
  readonly release: () => void;
  session?: ReturnType<ReturnType<typeof createPartRoutes>['open']>;
}

export interface PublicListener {
  readonly port: number;
  readonly stop: () => Promise<void>;
}

/* @internal */
export function createPublicHandler(
  deps: Readonly<PublicListenerDeps>,
): (request: Request, server: PublicServer | null) => Promise<Response> {
  return createPublicAdmission(deps).handle;
}

function createPublicAdmission(deps: Readonly<PublicListenerDeps>) {
  const state = { open: 0, control: 0 };

  const servers = new WeakMap<Request, PublicServer>();
  const mcpRequests = new WeakSet<Request>();

  const auth = deps.oauth.server;

  invariant(auth !== null, 'the public listener starts only with the public MCP route set');

  const app = createPublicApp({
    auth,
    host: deps.config.host,
    readCaller: deps.oauth.readCaller,
    readRequester: (request) => ({
      socketAddress: servers.get(request)?.requestIP(request)?.address ?? null,
      connectingIP: null,
      userAgent: request.headers.get('user-agent'),
    }),

    // A tool call can run for minutes, so no idle timeout ends it.
    respond: (request, principal) => {
      mcpRequests.add(request);
      servers.get(request)?.timeout(request, 0);

      return deps.mcp.respond(request, principal);
    },
  });

  const handleRequest = (request: Request, server: PublicServer | null): Promise<Response> => {
    if (server !== null) {
      servers.set(request, server);
    }

    return deps.routes?.publicHttp(request, server) ?? app.handle(request);
  };

  const serve = async (request: Request, server: PublicServer | null) => {
    const reserved = state.open >= MAX_OPEN;

    if (reserved && state.control >= MAX_CONTROL) {
      return buildTooMany();
    }

    const slot = reserved ? 'control' : 'open';

    state[slot] += 1;

    const release = createRelease(() => {
      state[slot] -= 1;
    });

    try {
      const admitted = reserved ? await readControlRequest(request) : request;

      if (admitted === null) {
        release();

        return buildTooMany();
      }

      // Address and idle timeout belong to the original Bun request even when we replay the body.
      const connected =
        server === null || admitted === request
          ? server
          : {
              requestIP: () => server.requestIP(request),
              timeout: (_request: Request, seconds: number) => {
                server.timeout(request, seconds);
              },
            };

      const response = await handleRequest(admitted, connected);

      if (!mcpRequests.has(admitted)) {
        return holdUntilDone(admitted, response, null, release);
      }

      const held = holdUntilDone(admitted, response, deps.mcp.readCallEnd(response), release);

      return keepVerified(admitted, held, {
        verify: auth.verify,
        everyMs: deps.reverifyMs ?? REVERIFY_MS,
      });
    } catch (error) {
      release();
      throw error;
    }
  };

  const servePublic = (request: Request, server: Bun.Server<PublicSocket>) => {
    const route = deps.routes?.publicSocket(request);

    if (!route || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return serve(request, server);
    }

    if (state.open >= MAX_OPEN) {
      return buildTooMany();
    }

    state.open += 1;

    const release = createRelease(() => {
      state.open -= 1;
    });

    const data = { route, request, address: server.requestIP(request)?.address ?? null, release };
    const upgraded = server.upgrade(request, { data });

    if (!upgraded) {
      release();
    }

    return upgraded ? undefined : new Response('upgrade failed', { status: 400 });
  };

  return { handle: serve, fetch: servePublic };
}

interface Reverify {
  readonly verify: (bearer: string) => Promise<unknown>;
  readonly everyMs: number;
}

function keepVerified(
  request: Request,
  response: Response,
  reverify: Readonly<Reverify>,
): Response {
  // The shared adapter reads the scheme in any case, so a stream it let through under `bearer`
  // must be checked too.
  const bearer = /^Bearer (?<token>\S+)$/iv.exec(request.headers.get('authorization') ?? '')
    ?.groups?.['token'];

  const isStream = response.headers.get('content-type')?.startsWith('text/event-stream') ?? false;

  if (bearer === undefined || response.body === null || !isStream) {
    return response;
  }

  const body = keepStreamVerified(response.body, {
    probeToken: async () => {
      const access = await reverify.verify(bearer);

      return access !== null;
    },
    everyMs: reverify.everyMs,
    startTimer: startRealTimer,
  });

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers],
  });
}

function createRelease(release: () => void): () => void {
  const state = { isReleased: false };

  return () => {
    if (!state.isReleased) {
      state.isReleased = true;

      release();
    }
  };
}

// MCP treats a dropped stream as no cancel, so a tool call runs on and keeps
// its slot until the tool ends.
async function waitThenRelease(callEnd: Promise<void>, release: () => void): Promise<void> {
  try {
    await callEnd;
  } finally {
    release();
  }
}

function holdUntilDone(
  request: Request,
  response: Response,
  callEnd: Promise<void> | null,
  release: () => void,
): Response {
  if (callEnd !== null) {
    ignoreRejection(waitThenRelease(callEnd, release), 'the end of a call only ever resolves');
  } else if (response.body === null) {
    release();

    return response;
  } else if (request.signal.aborted) {
    release();
  } else {
    request.signal.addEventListener('abort', release, { once: true });
  }

  if (response.body === null) {
    return response;
  }

  const onEnd = () => {
    if (callEnd === null) {
      request.signal.removeEventListener('abort', release);

      release();
    }
  };

  const held = tapStream(response.body, { onEnd });

  return new Response(held, {
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers],
  });
}

export function startPublicListener(deps: Readonly<PublicListenerDeps>): PublicListener {
  const admission = createPublicAdmission(deps);

  const server = Bun.serve<PublicSocket>({
    port: deps.config.port,
    maxRequestBodySize: MAX_BODY_BYTES,
    idleTimeout: IDLE_TIMEOUT_S,
    fetch: admission.fetch,
    websocket: {
      idleTimeout: 30,
      sendPings: true,
      open: (ws) => {
        invariant(deps.routes);

        const request = ws.data.request;
        const route = ws.data.route;
        const address = ws.data.address;

        const facts = readRequestFacts(request, {
          listener: 'public',
          peerAddress: address,
          takesCookies: false,
        });

        ws.data.session = deps.routes.open(ws, route, request, facts);
      },
      message: (ws, frame) => ws.data.session?.receive(frame),
      drain: (ws) => ws.data.session?.drain(),
      close: (ws) => {
        ws.data.session?.close();
        ws.data.release();
      },
    },
    error: (error) => {
      getImpdLogger('public').warning('public mcp: {message}', { message: error.message });

      return new Response('internal error', { status: 500 });
    },
  });

  getImpdLogger('public').info('public mcp on :{port} for {origin}', {
    port: String(deps.config.port),
    origin: deps.config.origin,
  });

  return {
    port: server.port ?? deps.config.port,
    stop: async () => {
      await deps.mcp.close();
      await server.stop(true);
    },
  };
}

async function readControlRequest(request: Request): Promise<Request | null> {
  if (request.method === 'DELETE') {
    return request;
  }

  if (request.body === null) {
    return null;
  }

  // A reservation bounds both the number of reads and their memory. Keep raw payloads intact.
  const bytes = new Uint8Array(MAX_CONTROL_BYTES);

  let length = 0;
  const body: ReadableStream<Uint8Array> = request.body;

  for await (const chunk of body) {
    if (length + chunk.byteLength >= MAX_CONTROL_BYTES) {
      return null;
    }

    bytes.set(chunk, length);

    length += chunk.byteLength;
  }

  return new Request(request.url, {
    method: request.method,
    headers: request.headers,
    signal: request.signal,
    body: bytes.subarray(0, length),
  });
}

function buildTooMany(): Response {
  return new Response('too many requests', { status: 503, headers: { 'retry-after': '1' } });
}
