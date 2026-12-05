import { ApiActorSchema } from '@impz/api';
import type { Identity } from '@impz/api';
import { isOneOf } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { toLegacyReach } from './to-legacy-reach';
import type { Principal } from './types';

// whoami's answer; the scope and imp patterns are the old fields, which stay until grants replace
// them
export function toIdentity(principal: Readonly<Principal>): Identity {
  invariant(
    isOneOf(principal.kind, ApiActorSchema.options),
    `a ${principal.kind} principal has no identity`,
  );

  const reach = toLegacyReach(principal);

  return {
    kind: principal.kind,
    name: principal.display,
    scope: reach.scope,
    imps: reach.imps,
    grantable: principal.grantable.map((secret) => secret.name),
    imageRefPrefix: principal.imageRefPrefix,
  };
}
