import { BUILD_CONTEXT_PATH, EXEC_PATH } from '@impz/api';
import type { ExecSocket } from '@impz/client';
import { Elysia, status } from 'elysia';
import { websocket } from 'elysia/websocket';
import { createRouteRegistry } from './create-route-registry';
import { createRouteSessions } from './create-route-sessions';
import { openInnerSocket } from './open-inner-socket';
import { readRequestFacts } from './read-request-facts';
import type {
  ApiPart,
  Caller,
  HttpRoute,
  RequestFacts,
  Route,
  SocketCaller,
  SocketRoute,
} from './types';

interface LegacyDispatch {
  readonly readSocketCaller: (
    request: Request,
    peerAddress: string | null,
  ) => Promise<SocketCaller | null>;
  readonly sendRpc: (request: Request, caller: Caller) => Promise<Response>;
  readonly upload: (request: Request, caller: Caller) => Promise<Response>;
  readonly connectExec: (url: string) => ExecSocket;
  readonly readPeer: (request: Request, address: string | null) => string | null;
}

interface PeerServer {
  readonly requestIP: (request: Request) => { readonly address: string } | null;
  readonly timeout: (request: Request, seconds: number) => void;
}

export function createPartRoutes(parts: readonly ApiPart[], legacy: LegacyDispatch) {
  const registry = createRouteRegistry(parts);
  const sessions = createRouteSessions();

  const api = new Elysia().use(websocket());

  const source = (
    request: Request,
    route: Route,
    server: PeerServer | null,
    listener: RequestFacts['listener'],
  ) => {
    const socket = server?.requestIP(request)?.address ?? null;

    if ('hours' in route.answersWithin || route.answersWithin.seconds > 25) {
      server?.timeout(request, 0);
    }

    return readRequestFacts(request, {
      listener,
      peerAddress: listener === 'api' ? legacy.readPeer(request, socket) : socket,
      takesCookies: route.takesCookies === true,
    });
  };

  for (const route of registry.list('api')) {
    if (isHttpRoute(route)) {
      api.all(route.path, { parse: 'none' }, (context) =>
        route.handle(context.request, source(context.request, route, context.server, 'api')),
      );
    } else {
      // Authenticate once, before the upgrade. Message handlers only see the verified caller.
      const plugin = new Elysia().use(websocket()).derive(async (context) => {
        const handshake = context.request;
        const facts = source(handshake, route, context.server, 'api');

        if (route.requiresCaller !== true) {
          return { handshake, facts };
        }

        const authenticated = await legacy.readSocketCaller(handshake, facts.peerAddress || null);

        if (authenticated === null) {
          return status(401, { error: 'unauthorized' });
        }

        return { handshake, facts: Object.freeze({ ...facts, authenticated }) };
      });

      api.use(
        plugin.ws(route.path, {
          open: (ws) => {
            const raw = ws.raw;
            const session = sessions.open(raw, route, ws.handshake, ws.facts);

            // Elysia's default message parser decodes JSON before user parsers.
            // Forward raw frames so text such as "12" remains text.
            raw.data.message = (_socket, frame) => {
              session.receive(frame);
            };

            raw.data.drain = session.drain;
            raw.data.close = session.close;
          },
        }),
      );
    }
  }

  return {
    api,
    close: sessions.close,
    closeCurrent: sessions.closeCurrent,
    send: (request: Request, caller: Caller): Promise<Response> => {
      const path = new URL(request.url).pathname;

      if (path.startsWith('/rpc/')) {
        return legacy.sendRpc(request, caller);
      }

      if (path === BUILD_CONTEXT_PATH) {
        return legacy.upload(request, caller);
      }

      const route = registry.find('api', path);

      if (route === null || !isHttpRoute(route)) {
        return Promise.resolve(new Response('not found', { status: 404 }));
      }

      return route.handle(request, innerFacts(request, caller));
    },
    connect: (url: string, caller: Caller): ExecSocket => {
      const path = new URL(url).pathname;

      if (path === EXEC_PATH) {
        return legacy.connectExec(url);
      }

      const route = registry.find('api', path);

      if (route === null || !('accept' in route) || route.requiresCaller === true) {
        throw new Error('unknown socket route');
      }

      const request = new Request(url);

      return openInnerSocket(sessions, route, request, innerFacts(request, caller));
    },
    publicHttp: (request: Request, server: PeerServer | null): Promise<Response> | null => {
      const route = registry.find('public', new URL(request.url).pathname);

      if (route === null) {
        return null;
      }

      if (!isHttpRoute(route)) {
        return Promise.resolve(new Response('upgrade required', { status: 426 }));
      }

      return route.handle(request, source(request, route, server, 'public'));
    },
    publicSocket: (request: Request): SocketRoute | null => {
      const route = registry.find('public', new URL(request.url).pathname);

      return route !== null && 'accept' in route ? route : null;
    },
    open: sessions.open,
  };
}

function isHttpRoute(route: Route): route is HttpRoute {
  return 'handle' in route;
}

function innerFacts(request: Request, caller: Caller): RequestFacts {
  return readRequestFacts(request, {
    listener: 'api',
    peerAddress: null,
    takesCookies: false,
    inProcess: caller,
  });
}
