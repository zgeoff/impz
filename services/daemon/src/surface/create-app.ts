import { ERROR_STATUS_MAP, MCP_PATH } from '@impz/api';
import { ORPCError, onError } from '@orpc/server';
import { RPCHandler } from '@orpc/server/fetch';
import type { Clock } from '@zgeoff/std';
import { Elysia } from 'elysia';
import { autoHead } from 'elysia/auto-head';
import { websocket } from 'elysia/websocket';
import { buildHealth } from '../api/build-health';
import { createOpenCallHandler } from '../api/create-open-call-handler';
import { createPartRoutes } from '../api/create-part-routes';
import type { SetMoveSend } from '../imp-ops/moves/create-set-move-send';
import type { MoveService } from '../imp-ops/moves/move-service';
import type { Principal } from '../platform/caller/types';
import { isAllowedOrigin } from '../platform/http/is-allowed-origin';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import { redeemPeerAddress } from '../services/wake-proxy/forwarded-peers';
import type { ForwardedPeers } from '../services/wake-proxy/forwarded-peers';
import { createDashboardRoutes } from './create-dashboard-routes';
import { createRouter } from './create-router';
import type { RouterDeps } from './create-router';
import { isLongRpcPath } from './is-long-rpc-path';
import { createMcpEndpoint } from './mcp/create-mcp-endpoint';
import type { MovePeerHandler } from './moves/create-move-peer-handler';
import type { PublicMcpTransport } from './oauth/public-listener';
import { withInternalErrors } from './with-internal-errors';
import { withRetryAfter } from './with-retry-after';

// Bun pings an idle exec socket and closes it when no answer comes, so a
// client that vanished without a close lets go of its session, and of the
// imp's idle timer, within a minute.
const EXEC_SOCKET_OPTIONS = { idleTimeout: 30, sendPings: true } as const;
const EVENT_KEEPALIVE_MS = 5000;

export interface AppDeps extends RouterDeps {
  // aborts when somebody logs out of the dashboard
  readonly readLogoutSignal: () => AbortSignal;

  // null when impd serves no public MCP route
  readonly publicOrigin: string | null;
  readonly config: { readonly dashboardDir: string | null };
  readonly clock: Clock;
  readonly peers: ForwardedPeers;
  readonly isReady: () => boolean;
  readonly moves: MoveService & MovePeerHandler & SetMoveSend;
  readonly logRpcFailure?: (failure: unknown) => void;
}

interface PeerServer {
  readonly requestIP: (request: Request) => { readonly address: string } | null;
  readonly timeout: (request: Request, seconds: number) => void;
}

export function createApp(deps: AppDeps) {
  const readCaller = (
    request: Request,
    server: Pick<PeerServer, 'requestIP'> | null,
    cookie: boolean,
    knownPeer?: string | null,
  ): Promise<Principal | null> => {
    const socket = server?.requestIP(request)?.address ?? null;

    const peer =
      knownPeer === undefined ? redeemPeerAddress(request, socket, deps.peers) : knownPeer;

    return deps.access.findCaller(request, { peer, cookie });
  };

  const logRpcFailure =
    deps.logRpcFailure ??
    ((failure: unknown) => {
      getImpdLogger('api').error('rpc failed: {failure}', { failure });
    });

  const routers = createRouter(deps);
  const router = routers.router;

  const handler = new RPCHandler(router, {
    errorStatuses: { ...ERROR_STATUS_MAP },

    // A silent event stream sends a comment this often, far inside the 360 s
    // that Bun's fetch waits for a byte.
    toFetchResponse: { eventStream: { keepAlive: { interval: EVENT_KEEPALIVE_MS } } },
    interceptors: [
      onError((failure) => {
        if (!(failure instanceof ORPCError)) {
          logRpcFailure(failure);
        }
      }),
    ],
    clientInterceptors: [
      (call) =>
        withInternalErrors(
          () => call.next(),
          (failure) => {
            logRpcFailure(failure);
          },
        ),
    ],
  });

  const openHandler = new RPCHandler(routers.open, {
    errorStatuses: { ...ERROR_STATUS_MAP },
    interceptors: [
      onError((failure) => {
        if (!(failure instanceof ORPCError)) {
          logRpcFailure(failure);
        }
      }),
    ],
    clientInterceptors: [(call) => withInternalErrors(() => call.next(), logRpcFailure)],
  });

  const openCalls = createOpenCallHandler(async (request, context) => {
    const answer = await openHandler.handle(request, { prefix: '/rpc', context });

    return answer.response ?? null;
  });

  const readEnds = (principal: Readonly<Principal>): AbortSignal | null => {
    const signals = [
      principal.kind === 'dashboard' ? deps.readLogoutSignal() : null,
      deps.access.readEnd(principal),
    ].filter((signal) => signal !== null);

    return signals.length === 0 ? null : AbortSignal.any(signals);
  };

  const handleRpc = async (request: Request, principal: Readonly<Principal>): Promise<Response> => {
    const handled = await handler.handle(request, {
      prefix: '/rpc',
      context: { principal, ends: readEnds(principal) },
    });

    if (!handled.matched) {
      return new Response('not found', { status: 404 });
    }

    return withRetryAfter(handled.response);
  };

  const routes = createPartRoutes(deps.apiParts.parts, {
    readCaller: async (request, from) => {
      const peer = from.peerAddress === '' ? null : from.peerAddress;

      const principal = await readCaller(request, null, from.takesCookies, peer);

      if (principal === null) {
        return null;
      }

      return { principal, ended: deps.access.readEnd(principal) ?? new AbortController().signal };
    },
    sendRpc: async (request, caller) => {
      const open = await openCalls.respond(request, null, caller);

      return open ?? handleRpc(request, caller.principal);
    },
    readPeer: (request, address) => redeemPeerAddress(request, address, deps.peers),
  });

  const mcpServers = new WeakMap<Request, PeerServer | null>();

  const mcp = createMcpEndpoint({
    clock: deps.clock,
    readCaller: (request) => readCaller(request, mcpServers.get(request) ?? null, false),
    send: routes.send,
    connect: routes.connect,
    readEnds,
  });

  // The public listener checks the bearer token before a request reaches the transport, and
  // hands over the principal it read with the request.
  const publicCallers = new WeakMap<Request, Principal>();

  const publicOrigin = deps.publicOrigin;

  const publicTransport = createMcpEndpoint({
    clock: deps.clock,
    readCaller: (request) => Promise.resolve(publicCallers.get(request) ?? null),
    send: routes.send,
    connect: routes.connect,
    readEnds,
    isCrossOrigin: (request) =>
      publicOrigin === null ||
      !isAllowedOrigin(request, { kind: 'public-route', origin: publicOrigin }),
    challenge: `Bearer resource_metadata="${publicOrigin ?? ''}/.well-known/oauth-protected-resource/mcp"`,
  });

  const publicMcp: PublicMcpTransport = {
    respond: (request, principal) => {
      publicCallers.set(request, principal);

      return publicTransport.respond(request);
    },
    close: publicTransport.close,
    readCallEnd: publicTransport.readCallEnd,
  };

  const dashboardRoutes = createDashboardRoutes(deps.config.dashboardDir);

  // Elysia answers a HEAD on a GET route only through autoHead.
  const app = new Elysia()
    .use(autoHead())
    .use(websocket(EXEC_SOCKET_OPTIONS))
    .get('/health', () =>
      buildHealth(
        deps.apiParts.parts,
        deps.isReady(),
        buildHealthWarnings(deps.imps.readRebootReason(), deps.storage.readWarnings()),
      ),
    )
    .use(dashboardRoutes)

    // parse: 'none' leaves the body unread for oRPC.
    .all('/rpc*', { parse: 'none' }, async (context) => {
      if (isLongRpcPath(new URL(context.request.url).pathname)) {
        context.server?.timeout(context.request, 0);
      }

      const peer = redeemPeerAddress(
        context.request,
        context.server?.requestIP(context.request)?.address ?? null,
        deps.peers,
      );

      const answered = await openCalls.respond(context.request, peer);

      if (answered !== null) {
        return answered;
      }

      const principal = await readCaller(context.request, context.server, true, peer);

      if (principal === null) {
        return Response.json({ error: 'unauthorized' }, { status: 401 });
      }

      return handleRpc(context.request, principal);
    })

    // A tool call can run for minutes, so no idle timeout ends it.
    .all(MCP_PATH, { parse: 'none' }, (context) => {
      context.server?.timeout(context.request, 0);
      mcpServers.set(context.request, context.server);

      return mcp.respond(context.request);
    })

    // The peer is the connected socket's address, never one a proxy
    // forwarded.
    .post('/move/:step', { parse: 'none' }, (context) => {
      context.server?.timeout(context.request, 0);
      const peer = context.server?.requestIP(context.request)?.address ?? null;

      return deps.moves.respond(context.request, peer);
    })

    // the receiver's calls on the ticket that this host holds as the sender: accept, abort, ask,
    // done; `:step` matches one path segment, so `/move/:step` never reaches them
    .post('/move/send/:call', { parse: 'none' }, (context) => {
      context.server?.timeout(context.request, 0);
      const peer = context.server?.requestIP(context.request)?.address ?? null;

      return deps.moves.respond(context.request, peer);
    })

    // a peer's signed read of the set that this host sent it, answered by the same handler
    .get('/move/set/index', { parse: 'none' }, (context) => {
      context.server?.timeout(context.request, 0);
      const peer = context.server?.requestIP(context.request)?.address ?? null;

      return deps.moves.respond(context.request, peer);
    })
    .get('/move/set/blob/:hex', { parse: 'none' }, (context) => {
      context.server?.timeout(context.request, 0);
      const peer = context.server?.requestIP(context.request)?.address ?? null;

      return deps.moves.respond(context.request, peer);
    })

    .use(routes.api);

  return {
    app,
    router,
    openRouter: routers.open,
    publicMcp,
    routes,

    closeExecSessions: (reason: 'disconnect' | 'shutdown' = 'disconnect') => {
      if (reason === 'shutdown') {
        routes.close();
      } else {
        routes.closeCurrent();
      }
    },
  };
}

function buildHealthWarnings(
  rebootReason: string | null,
  storageWarnings: readonly string[],
): string[] {
  const reboot = rebootReason === null ? [] : [`host needs a reboot: ${rebootReason}`];

  return [...reboot, ...storageWarnings];
}
