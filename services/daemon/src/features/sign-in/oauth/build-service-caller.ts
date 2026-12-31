import type { Scope } from '@impz/api';
import type { Access } from '@zgeoff/mcp-auth';
import type { Principal } from '../../../platform/caller/types';
import { toLegacyGrants } from '../../../services/access/principal/to-legacy-grants';
import type { ImpLimits } from './imp-limits-schema';
import { pickGrantScope } from './pick-grant-scope';
import type { ServiceClients } from './read-service-settings';

type ServiceAccess = Extract<Access<Scope, ImpLimits>, { kind: 'service' }>;

// A client the token file names but the clients file does not would reach every imp, so it gets no
// principal; with no scope left, the lowest scope would still read every imp its entry names.
export function buildServiceCaller(
  access: Readonly<ServiceAccess>,
  clients: ServiceClients,
  hostId: string,
): Principal | null {
  const clientName = access.clientName.slice('service:'.length);

  // an own-property check, so a name such as `constructor` finds no inherited member
  const entry = Object.hasOwn(clients, clientName) ? clients[clientName] : undefined;

  if (entry === undefined || access.scopes.length === 0) {
    return null;
  }

  return {
    id: { iss: `host:${hostId}`, sub: access.clientName },
    kind: 'service',
    display: access.clientName,
    leaseDisplay: `${access.clientName} via client credentials`,
    grants: toLegacyGrants({ scope: pickGrantScope(access.scopes), imps: entry.imps }),
    grantable: [],
    imageRefPrefix: null,
    credentialId: access.clientName,
    revokedBy: [],
    expiresAt: null,
    impId: null,
    canOwn: true,
  };
}
