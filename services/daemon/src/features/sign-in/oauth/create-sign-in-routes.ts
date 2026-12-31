import type { Scope } from '@impz/api';
import { getErrorMessage } from '@impz/shared';
import type { MCPAuth, Requester } from '@zgeoff/mcp-auth';
import { createMCPHTTPApp } from '@zgeoff/mcp-auth/elysia';
import { Elysia, NotFound } from 'elysia';
import type { HttpRoute, RequestFacts } from '../../../api/types';
import { getImpdLogger } from '../../../platform/process/get-impd-logger';
import type { ImpLimits } from './imp-limits-schema';
import { recordSecurityEvent } from './record-security-event';

const UNKNOWN_REQUESTER: Requester = { socketAddress: null, connectingIP: null, userAgent: null };

// The sign-in pages, the token calls and the metadata that an OAuth client reads. None without a
// public address.
export function createSignInRoutes(auth: MCPAuth<Scope, ImpLimits> | null): readonly HttpRoute[] {
  if (auth === null) {
    return [];
  }

  const requesters = new WeakMap<Request, Requester>();

  const app = createOAuthApp(auth, (request) => requesters.get(request) ?? UNKNOWN_REQUESTER);

  const respond = (request: Request, from: RequestFacts): Promise<Response> => {
    requesters.set(request, {
      socketAddress: from.peerAddress === '' ? null : from.peerAddress,
      connectingIP: null,
      userAgent: request.headers.get('user-agent'),
    });

    return app.handle(request);
  };

  const machine = auth.paths.machine;

  const paths = [
    ...Object.values(auth.paths.browser),
    machine.token,
    machine.revoke,
    machine.authorizationServerMetadata,
    machine.resourceMetadata,
    machine.mcpResourceMetadata,
  ];

  return paths.map((path) => ({
    path,
    on: ['public'],
    answersWithin: { seconds: 25 },
    handle: respond,
  }));
}

// The app serves nothing of impd's own, so no path lies beside the OAuth server.
const NO_OWN_PATHS = '/.impd-none';

function createOAuthApp(
  auth: MCPAuth<Scope, ImpLimits>,
  readRequester: (request: Request) => Requester,
) {
  const oauth = createMCPHTTPApp({
    auth,
    hosts: new Set([new URL(auth.issuer).host]),
    origins: new Set([auth.issuer]),
    readRequester,
    security: { record: recordSecurityEvent },
    mcp: { fetch: refuseMcp },
    besidePrefix: NO_OWN_PATHS,
  });

  return new Elysia({ strictPath: true })
    .onError((context) => {
      if (context.error instanceof NotFound) {
        return new Response('not found', { status: 404 });
      }

      getImpdLogger('public').warning('public sign-in: {error}', {
        error: getErrorMessage(context.error),
      });

      return new Response('internal error', { status: 500 });
    })
    .use(oauth);
}

// Another part serves the MCP path, so no request for it comes here.
function refuseMcp(): Promise<Response> {
  return Promise.resolve(new Response('not found', { status: 404 }));
}
