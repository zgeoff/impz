import type { ExecSocket } from '@impz/client';
import { Elysia, status } from 'elysia';
import { websocket } from 'elysia/websocket';
import invariant from 'tiny-invariant';
import { createInProcessSocket } from './create-in-process-socket';
import { createRouteRegistry } from './create-route-registry';
import { createRouteSessions } from './create-route-sessions';
import { openInnerSocket } from './open-inner-socket';
import { readBufferedAmount } from './read-buffered-amount';
import { readRequestFacts } from './read-request-facts';
import type { ApiPart, Caller, HttpRoute, RequestFacts, Route, SocketRoute } from './types';

type CallerFacts = Pick<RequestFacts, 'listener' | 'peerAddress' | 'takesCookies'>;

// what the public listener needs to serve a part's answer
export interface PublicAnswer {
  readonly response: Response;

  // null when the work ends with the answer
  readonly workEnd: Promise<void> | null;

  // Asks again whether the caller may still call; null when the handler found none.
  readonly probeCaller: (() => Promise<boolean>) | null;
}

interface PublicCall {
  readonly admit: () => void;
}

interface LegacyDispatch {
  readonly readCaller: (request: Request, from: Readonly<CallerFacts>) => Promise<Caller | null>;
  readonly sendRpc: (request: Request, caller: Caller) => Promise<Response>;
  readonly readPeer: (request: Request, address: string | null) => string | null;
}

interface PeerServer {
  readonly requestIP: (request: Request) => { readonly address: string } | null;
  readonly timeout: (request: Request, seconds: number) => void;
}

export function createPartRoutes(parts: readonly ApiPart[], legacy: LegacyDispatch) {
  const registry = createRouteRegistry(parts);
  const sessions = createRouteSessions();

  const publicCalls = new WeakMap<Request, PublicCall>();
  const api = new Elysia().use(websocket());

  const upgrades = registry.list('api').filter((route) => 'upgrade' in route);

  const disconnectUpgrades = () => {
    for (const route of upgrades) {
      route.disconnect();
    }
  };

  const source = (
    request: Request,
    route: Route,
    server: PeerServer | null,
    listener: RequestFacts['listener'],
  ) => {
    const socket = server?.requestIP(request)?.address ?? null;

    // Bun keeps a lifted timeout for the rest of the connection, so a stranger on the public
    // listener could hold one open for ever: there, a found caller lifts it.
    if (listener === 'api' && isLongRoute(route)) {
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
      api.all(route.path, { parse: 'none' }, async (context) => {
        const facts = source(context.request, route, context.server, 'api');

        if (route.requiresCaller !== true) {
          return route.handle(context.request, facts);
        }

        const caller = await legacy.readCaller(context.request, facts);

        return caller === null
          ? Response.json({ error: 'unauthorized' }, { status: 401 })
          : route.handle(context.request, caller);
      });
    } else if ('upgrade' in route) {
      const plugin = new Elysia().use(websocket()).derive(async (context) => {
        const facts = source(context.request, route, context.server, 'api');

        const open = await route.upgrade(context.request, facts, () =>
          legacy.readCaller(context.request, facts),
        );

        return open === null ? status(401, { error: 'unauthorized' }) : { open };
      });

      api.use(
        plugin.ws(route.path, {
          open: (ws) => {
            const raw = ws.raw;

            if (sessions.stopping.aborted) {
              raw.close(1012, 'impd is restarting');

              return;
            }

            const session = ws.open({
              sendText: (data) => {
                raw.send(data);
              },
              sendBinary: (data) => raw.send(data) !== 0,
              close: (code, reason) => {
                raw.close(code, reason);
              },
              readBufferedAmount: () => readBufferedAmount(raw),
            });

            if (session !== null) {
              raw.data.message = (_socket, frame) => {
                session.receive(frame);
              };

              raw.data.drain = () => {
                session.drain?.();
              };

              raw.data.close = session.close;
            }
          },
        }),
      );
    } else {
      // Authenticate once, before the upgrade. Message handlers only see the verified caller.
      const plugin = new Elysia().use(websocket()).derive(async (context) => {
        const handshake = context.request;
        const facts = source(handshake, route, context.server, 'api');

        if (route.requiresCaller !== true) {
          return { handshake, facts };
        }

        const authenticated = await legacy.readCaller(handshake, facts);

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
    close: () => {
      sessions.close();

      disconnectUpgrades();
    },
    closeCurrent: () => {
      sessions.closeCurrent();

      disconnectUpgrades();
    },
    send: (request: Request, caller: Caller): Promise<Response> => {
      const path = new URL(request.url).pathname;

      if (path.startsWith('/rpc/')) {
        return legacy.sendRpc(request, caller);
      }

      const route = registry.find('api', path);

      if (route === null || !isHttpRoute(route)) {
        return Promise.resolve(new Response('not found', { status: 404 }));
      }

      return route.requiresCaller === true
        ? route.handle(request, caller)
        : route.handle(request, innerFacts(request, caller));
    },
    connect: (url: string, caller: Caller): ExecSocket => {
      const request = new Request(url);

      const route = registry.find('api', new URL(url).pathname);
      const facts = innerFacts(request, caller);

      if (route !== null && 'upgrade' in route) {
        const opening = route.upgrade(request, facts, () => Promise.resolve(caller));

        return createInProcessSocket(async (peer) => {
          const open = await opening;

          if (sessions.stopping.aborted) {
            peer.close(1012, 'impd is restarting');

            return null;
          }

          return open?.(peer) ?? null;
        });
      }

      if (route === null || !('accept' in route) || route.requiresCaller === true) {
        throw new Error('unknown socket route');
      }

      return openInnerSocket(sessions, route, request, facts);
    },

    // for a handler that finds its own caller
    findCaller: async (request: Request, from: Readonly<CallerFacts>): Promise<Caller | null> => {
      const caller = await legacy.readCaller(request, from);

      if (caller !== null && from.listener === 'public') {
        publicCalls.get(request)?.admit();
      }

      return caller;
    },
    publicHttp: async (
      request: Request,
      server: PeerServer | null,
    ): Promise<PublicAnswer | null> => {
      const route = registry.find('public', new URL(request.url).pathname);

      if (route === null) {
        return null;
      }

      if (!isHttpRoute(route)) {
        const refused = new Response('upgrade required', { status: 426 });

        return { response: refused, workEnd: null, probeCaller: null };
      }

      invariant(route.requiresCaller !== true, 'The public listener knows no caller.');

      const facts = source(request, route, server, 'public');
      const call = { isAdmitted: false };

      publicCalls.set(request, {
        admit: () => {
          call.isAdmitted = true;

          if (isLongRoute(route)) {
            server?.timeout(request, 0);
          }
        },
      });

      const response = await route.handle(request, facts);

      return {
        response,
        workEnd: route.readWorkEnd?.(response) ?? null,
        probeCaller: call.isAdmitted
          ? async () => {
              const caller = await legacy.readCaller(request, facts);

              return caller !== null;
            }
          : null,
      };
    },
    publicSocket: (request: Request): SocketRoute | null => {
      const route = registry.find('public', new URL(request.url).pathname);

      return route !== null && 'accept' in route ? route : null;
    },
    open: sessions.open,
  };
}

export type PublicRoutes = Pick<
  ReturnType<typeof createPartRoutes>,
  'publicHttp' | 'publicSocket' | 'open'
>;

function isLongRoute(route: Readonly<Route>): boolean {
  return 'hours' in route.answersWithin || route.answersWithin.seconds > 25;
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
