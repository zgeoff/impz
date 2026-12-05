import { createImpClient } from '@impz/client';
import type { ExecSocket } from '@impz/client';
import { createGrantGuard, createHttpTransport, pickHighestScope } from '@impz/mcp';
import type { HttpTransport } from '@impz/mcp';
import packageJson from '../../../package.json' with { type: 'json' };
import { isAllowedOrigin } from '../../platform/http/is-allowed-origin';
import type { Authenticated } from '../../platform/principal/authenticated';

const IN_PROCESS_URL = 'http://impd.internal';

export interface McpEndpointDeps {
  readonly readCaller: (request: Request) => Promise<Authenticated | null>;
  readonly handleRpc: (
    request: Request,
    authenticated: Readonly<Authenticated>,
  ) => Promise<Response>;
  readonly connectExec: (url: string) => ExecSocket;
  readonly readEnds: (authenticated: Readonly<Authenticated>) => AbortSignal | null;
  readonly isCrossOrigin?: (request: Request) => boolean;
  readonly challenge?: string;
}

export function createMcpEndpoint(deps: Readonly<McpEndpointDeps>): HttpTransport {
  return createHttpTransport({
    version: packageJson.version,
    isCrossOrigin:
      deps.isCrossOrigin ??
      ((request) => !isAllowedOrigin(request, { kind: 'browser-same-origin' })),
    ...(deps.challenge !== undefined && { challenge: deps.challenge }),
    authenticate: async (request) => {
      const authenticated = await deps.readCaller(request);

      if (authenticated === null) {
        return null;
      }

      const principal = authenticated.principal;
      const grants = principal.grants;
      const sendClientRequest = (rpc: Request) => deps.handleRpc(rpc, authenticated);

      const client = createImpClient({
        url: IN_PROCESS_URL,
        fetch: sendClientRequest,
        connect: deps.connectExec,
      });

      return {
        key: `${principal.kind}:${principal.credentialId}`,
        scope: pickHighestScope(grants) ?? 'read',
        client,
        guard: createGrantGuard(grants),
        ends: deps.readEnds(authenticated),
      };
    },
  });
}
