import { ignoreRejection } from '@zgeoff/std';
import type { PublicAnswer, PublicRoutes } from '../../api/create-part-routes';
import { readRequestFacts } from '../../api/read-request-facts';
import type { SocketRoute } from '../../api/types';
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

// An access token lives 15 minutes, so an open stream asks for its caller again before then.
const REVERIFY_MS = 10 * 60_000;

interface PublicAddress {
  readonly origin: string;

  // the Host header that the front sends, which names the public origin
  readonly host: string;
  readonly port: number;
}

export interface PublicListenerDeps {
  readonly config: PublicAddress;
  readonly routes: PublicRoutes;

  // how often an open stream asks again whether its caller may still call
  readonly reverifyMs?: number;
}

type PublicServer = Pick<Bun.Server<PublicSocket>, 'timeout' | 'requestIP'>;

interface PublicSocket {
  readonly request: Request;
  readonly route: SocketRoute;
  readonly address: string | null;
  readonly release: () => void;
  session?: ReturnType<PublicRoutes['open']>;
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

  const serve = async (request: Request, server: PublicServer | null) => {
    if (isForOtherHost(request, deps.config)) {
      return refuseHost(request);
    }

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

      const answer = await deps.routes.publicHttp(admitted, connected);

      if (answer === null) {
        release();

        return new Response('not found', { status: 404 });
      }

      const held = holdUntilDone(admitted, answer.response, answer.workEnd, release);

      return keepVerified(held, answer.probeCaller, deps.reverifyMs ?? REVERIFY_MS);
    } catch (error) {
      release();
      throw error;
    }
  };

  const servePublic = (request: Request, server: Bun.Server<PublicSocket>) => {
    const route = deps.routes.publicSocket(request);

    if (route === null || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return serve(request, server);
    }

    if (isForOtherHost(request, deps.config)) {
      return refuseHost(request);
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

// A page that reaches the port under another name, such as through DNS rebinding, gets nothing.
function isForOtherHost(request: Request, config: Pick<PublicAddress, 'host'>): boolean {
  return request.headers.get('host') !== config.host;
}

function refuseHost(request: Request): Response {
  getImpdLogger('public').warning('refused a request for another host at {path}', {
    path: new URL(request.url).pathname,
  });

  return new Response(null, { status: 403 });
}

function keepVerified(
  response: Response,
  probeCaller: PublicAnswer['probeCaller'],
  everyMs: number,
): Response {
  const isStream = response.headers.get('content-type')?.startsWith('text/event-stream') ?? false;

  if (probeCaller === null || response.body === null || !isStream) {
    return response;
  }

  const body = keepStreamVerified(response.body, {
    probeToken: probeCaller,
    everyMs,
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

// A dropped stream cancels no work, so the work runs on and keeps its slot until it ends.
async function waitThenRelease(workEnd: Promise<void>, release: () => void): Promise<void> {
  try {
    await workEnd;
  } finally {
    release();
  }
}

function holdUntilDone(
  request: Request,
  response: Response,
  workEnd: Promise<void> | null,
  release: () => void,
): Response {
  if (workEnd !== null) {
    ignoreRejection(waitThenRelease(workEnd, release), 'the end of the work only ever resolves');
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
    if (workEnd === null) {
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
    stop: () => server.stop(true),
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
