import type { Scope } from '@impz/api';
import type { Access } from '@zgeoff/mcp-auth';
import type { Principal } from '../../platform/caller/types';
import type { Authenticator } from '../../services/access/auth/types';
import type { ImpLimits } from '../oauth/imp-limits-schema';

// The public MCP route's OAuth server has already checked the bearer token and gives its access. A
// grant or approving token that went since is refused.
export function createOAuthAuthenticator(
  access: Access<Scope, ImpLimits>,
  readCaller: (access: Access<Scope, ImpLimits>) => Promise<Principal | null>,
): Authenticator {
  return {
    on: ['public'],
    authenticate: async () => {
      const found = await readCaller(access);

      return found === null
        ? { kind: 'refused', message: 'the grant or its approving token is gone' }
        : { kind: 'principal', principal: found };
    },
  };
}
