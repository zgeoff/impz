import type { Scope } from '@impz/api';
import type { Access } from '@zgeoff/mcp-auth';
import type { Authenticated } from '../../platform/principal/authenticated';
import type { Caller } from '../../platform/principal/caller';
import { toLegacyGrants } from '../../platform/principal/to-legacy-grants';
import type { ImpLimits } from './imp-limits-schema';
import { pickGrantScope } from './pick-grant-scope';
import type { ServiceClients } from './read-service-settings';

type ServiceAccess = Extract<Access<Scope, ImpLimits>, { kind: 'service' }>;

// A client the token file names but the clients file does not would reach every imp, so it gets no
// caller; with no scope left, the lowest scope would still read every imp its entry names.
export function buildServiceCaller(
  access: Readonly<ServiceAccess>,
  clients: ServiceClients,
  hostId: string,
): Authenticated | null {
  const clientName = access.clientName.slice('service:'.length);

  // an own-property check, so a name such as `constructor` finds no inherited member
  const entry = Object.hasOwn(clients, clientName) ? clients[clientName] : undefined;

  if (entry === undefined || access.scopes.length === 0) {
    return null;
  }

  const caller: Caller = {
    kind: 'service',
    name: access.clientName,
    scope: pickGrantScope(access.scopes),
    imps: entry.imps,
    grantable: [],
    imageRefPrefix: null,
    tokenId: null,
    grantId: null,
    expiresAt: null,
    principal: access.clientName,
    display: `${access.clientName} via client credentials`,
  };

  return {
    caller,
    principal: {
      id: { iss: `host:${hostId}`, sub: access.clientName },
      kind: 'service',
      display: caller.name,
      grants: toLegacyGrants(caller),
      grantable: [],
      imageRefPrefix: null,
      credentialId: access.clientName,
      revokedBy: [],
      expiresAt: null,
      impId: null,
      canOwn: true,
    },
  };
}
