import type { ImpClient } from '@impz/client';
import { createGrantGuard, createHttpTransport, pickHighestScope } from '@impz/mcp';
import type { Clock } from '@zgeoff/std';
import type { Caller, HttpRoute, RequestFacts } from '../../api/types';

export interface McpDeps {
  readonly clock: Clock;
  readonly version: string;

  // the published client as this caller, without leaving the process
  readonly openClient: (caller: Caller) => ImpClient;
  readonly findCaller: (request: Request, from: RequestFacts) => Promise<Caller | null>;

  // whether a browser sent the request from a page of another origin than the listener's own
  readonly isFromOtherPage: (request: Request, from: RequestFacts) => boolean;

  // the public address of this impd, for the 401 that starts an OAuth sign-in; null when it has none
  readonly publicOrigin: string | null;
  readonly logRefusal: (reason: string, from: RequestFacts) => void;
}

export function createMcp(deps: Readonly<McpDeps>) {
  // both listeners share its sessions, commands and output, which it keeps apart by caller
  const transport = createHttpTransport({ clock: deps.clock, version: deps.version });
  const state = { isClosing: false };

  const respond = async (request: Request, from: RequestFacts): Promise<Response> => {
    if (deps.isFromOtherPage(request, from)) {
      const reason = 'a page on another origin may not call MCP';

      deps.logRefusal(reason, from);

      return buildText(403, reason);
    }

    const caller = await deps.findCaller(request, from);

    if (caller === null) {
      return buildText(401, 'unauthorized', {
        'www-authenticate': buildChallenge(from, deps.publicOrigin),
      });
    }

    // the lookup above can end after the transport closed
    if (state.isClosing) {
      return buildText(503, 'impd is stopping');
    }

    const principal = caller.principal;

    return transport.respond(request, {
      key: `${principal.kind}:${principal.credentialId}`,
      scope: pickHighestScope(principal.grants) ?? 'read',
      client: deps.openClient(caller),
      guard: createGrantGuard(principal.grants),
      ends: caller.ended,
    });
  };

  // the longest wait of a tool is 30 minutes
  const answers = {
    answersWithin: { hours: 1 },
    handle: respond,
    readWorkEnd: transport.readCallEnd,
  } as const;

  const close = async () => {
    state.isClosing = true;

    await transport.close();
  };

  return {
    name: 'mcp' as const,
    routes: [
      { ...answers, path: '/mcp', on: ['api', 'public'] },

      // a client that was given only the public address
      { ...answers, path: '/', on: ['public'] },
    ] as const satisfies readonly HttpRoute[],
    open: () => Promise.resolve(close),
  };
}

function buildText(
  status: number,
  text: string,
  headers: Readonly<Record<string, string>> = {},
): Response {
  return new Response(`${text}\n`, {
    status,
    headers: { 'content-type': 'text/plain', ...headers },
  });
}

const METADATA_PATH = '/.well-known/oauth-protected-resource/mcp';

// On the public listener an OAuth client learns from this where to sign in.
function buildChallenge(from: RequestFacts, publicOrigin: string | null): string {
  if (from.listener === 'api' || publicOrigin === null) {
    return 'Bearer';
  }

  const metadata = `resource_metadata="${publicOrigin}${METADATA_PATH}"`;

  return from.bearer === null ? `Bearer ${metadata}` : `Bearer error="invalid_token", ${metadata}`;
}
