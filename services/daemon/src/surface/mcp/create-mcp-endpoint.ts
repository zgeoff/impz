import { createImpClient } from '@impz/client';
import type { ExecSocket } from '@impz/client';
import { createGrantGuard, createHttpTransport, pickHighestScope } from '@impz/mcp';
import type { HttpTransport } from '@impz/mcp';
import type { Clock } from '@zgeoff/std';
import packageJson from '../../../package.json' with { type: 'json' };
import { isAllowedOrigin } from '../../platform/http/is-allowed-origin';
import type { Principal } from '../../platform/principal/types';

const IN_PROCESS_URL = 'http://impd.internal';

export interface McpEndpointDeps {
  readonly clock: Clock;
  readonly readCaller: (request: Request) => Promise<Principal | null>;
  readonly handleRpc: (request: Request, principal: Readonly<Principal>) => Promise<Response>;
  readonly connectExec: (url: string) => ExecSocket;
  readonly readEnds: (principal: Readonly<Principal>) => AbortSignal | null;
  readonly isCrossOrigin?: (request: Request) => boolean;
  readonly challenge?: string;
}

export function createMcpEndpoint(deps: Readonly<McpEndpointDeps>): HttpTransport {
  return createHttpTransport({
    clock: deps.clock,
    version: packageJson.version,
    isCrossOrigin:
      deps.isCrossOrigin ??
      ((request) => !isAllowedOrigin(request, { kind: 'browser-same-origin' })),
    ...(deps.challenge !== undefined && { challenge: deps.challenge }),
    authenticate: async (request) => {
      const principal = await deps.readCaller(request);

      if (principal === null) {
        return null;
      }

      const grants = principal.grants;
      const sendClientRequest = (rpc: Request) => deps.handleRpc(rpc, principal);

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
        ends: deps.readEnds(principal),
      };
    },
  });
}
