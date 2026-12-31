import { createImpClient } from '@impz/client';
import type { Clock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import packageJson from '../../package.json' with { type: 'json' };
import type { createPartRoutes } from '../api/create-part-routes';
import type { Caller, RequestFacts } from '../api/types';
import { isAllowedOrigin } from '../platform/http/is-allowed-origin';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { McpDeps } from './create-parts';

type McpRoutes = Pick<ReturnType<typeof createPartRoutes>, 'send' | 'connect' | 'findCaller'>;

interface McpLink {
  readonly deps: McpDeps;

  // hands over the routes of every part, which the MCP server calls while it answers a request
  readonly connect: (routes: McpRoutes) => void;
}

// The MCP server is itself a part with routes, so the routes it calls exist only after it.
export function createMcpLink(clock: Clock, publicOrigin: string | null): McpLink {
  const holder: { routes: McpRoutes | null } = { routes: null };

  const readRoutes = (): McpRoutes => {
    invariant(holder.routes !== null, 'The MCP server answers only once impd has its routes.');

    return holder.routes;
  };

  return {
    deps: {
      clock,
      version: packageJson.version,
      openClient: (caller) => openClient(readRoutes(), caller),
      findCaller: (request, from) => readRoutes().findCaller(request, from),
      isFromOtherPage: (request, from) => isFromOtherPage(request, from, publicOrigin),
      publicOrigin,
      logRefusal: (reason, from) => {
        getImpdLogger(from.listener).warning('mcp: {reason}', { reason });
      },
    },
    connect: (routes) => {
      holder.routes = routes;
    },
  };
}

const IN_PROCESS_URL = 'http://impd.internal';

function openClient(routes: McpRoutes, caller: Caller) {
  const sendClientRequest = (request: Request) => routes.send(request, caller);

  return createImpClient({
    url: IN_PROCESS_URL,
    fetch: sendClientRequest,
    connect: (url) => routes.connect(url, caller),
  });
}

function isFromOtherPage(
  request: Request,
  from: RequestFacts,
  publicOrigin: string | null,
): boolean {
  if (from.listener === 'api') {
    return !isAllowedOrigin(request, { kind: 'browser-same-origin' });
  }

  return (
    publicOrigin === null ||
    !isAllowedOrigin(request, { kind: 'public-route', origin: publicOrigin })
  );
}
