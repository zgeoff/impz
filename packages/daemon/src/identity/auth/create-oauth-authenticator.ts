import type { Scope } from '@impz/api';
import type { Access } from '@zgeoff/mcp-auth';
import type { Authenticated } from '../../platform/principal/authenticated';
import type { ImpLimits } from '../oauth/imp-limits-schema';
import type { Authenticator } from './types';

// The public MCP route's OAuth server has already checked the bearer token and gives its access. A
// grant or approving token that went since is refused.
export function createOAuthAuthenticator(
  access: Access<Scope, ImpLimits>,
  readCaller: (access: Access<Scope, ImpLimits>) => Promise<Authenticated | null>,
): Authenticator {
  return {
    name: 'oauth',
    authenticate: async () => {
      const found = await readCaller(access);

      return found === null
        ? { kind: 'refused', message: 'the grant or its approving token is gone' }
        : { kind: 'principal', ...found };
    },
  };
}
