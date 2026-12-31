import type { Completed } from '../../../services/secrets-and-grants/credentials/types';
import type { ResolveUpstream, Upstream } from './create-forwarder';

interface PickUpstreamDeps {
  readonly host: string;
  readonly resolveUpstream: ResolveUpstream;
}

// A test upstream stands in for the host itself, whether or not the rule spells the host's own
// origin out. It replaces no other origin that a rule names.
export function pickUpstream(
  deps: PickUpstreamDeps,
  credential: Pick<Completed, 'origin'>,
): Upstream {
  return credential.origin === `https://${deps.host}`
    ? deps.resolveUpstream(deps.host)
    : { origin: credential.origin, ca: null };
}
