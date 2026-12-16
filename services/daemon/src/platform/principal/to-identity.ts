import type { Identity } from '@impz/api';
import { toApiActor } from './to-api-actor';
import { toLegacyReach } from './to-legacy-reach';
import type { Principal } from './types';

// whoami's answer; the scope and imp patterns are the old fields, which stay until grants replace
// them
export function toIdentity(principal: Readonly<Principal>): Identity {
  const reach = toLegacyReach(principal);

  return {
    kind: toApiActor(principal.kind),
    name: principal.display,
    scope: reach.scope,
    imps: reach.imps,
    grantable: principal.grantable.map((secret) => secret.name),
    imageRefPrefix: principal.imageRefPrefix,
  };
}
