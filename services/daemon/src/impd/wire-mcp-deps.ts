import { createImpClient } from '@impz/client';
import type { Clock } from '@zgeoff/std';
import packageJson from '../../package.json' with { type: 'json' };
import type { createPartRoutes } from '../api/create-part-routes';
import type { Caller, RequestFacts } from '../api/types';
import { isAllowedOrigin } from '../platform/http/is-allowed-origin';
import { getImpdLogger } from '../platform/process/get-impd-logger';
import type { McpDeps } from './create-parts';

type McpRoutes = Pick<ReturnType<typeof createPartRoutes>, 'send' | 'connect' | 'findCaller'>;

// The MCP server calls the routes of every part as its caller. It is itself one of those parts, so
// it finds the routes when a request comes.
export function wireMcpDeps(
  clock: Clock,
  publicOrigin: string | null,
  findRoutes: () => McpRoutes,
): McpDeps {
  return {
    clock,
    version: packageJson.version,
    openClient: (caller) => openClient(findRoutes(), caller),
    findCaller: (request, from) => findRoutes().findCaller(request, from),
    isFromOtherPage: (request, from) => isFromOtherPage(request, from, publicOrigin),
    publicOrigin,
    logRefusal: (reason, from) => {
      getImpdLogger(from.listener).warning('mcp: {reason}', { reason });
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
