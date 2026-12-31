import type { Completed } from '../../../services/secrets-and-grants/credentials/types';
import type { ResolveUpstream, Upstream } from './create-forwarder';

interface PickUpstreamDeps {
  readonly host: string;
  readonly resolveUpstream: ResolveUpstream;
}

// A rule can send its host's requests to an origin of its own, which no test upstream replaces.
export function pickUpstream(
  deps: PickUpstreamDeps,
  credential: Pick<Completed, 'origin'>,
): Upstream {
  return credential.origin === `https://${deps.host}`
    ? deps.resolveUpstream(deps.host)
    : { origin: credential.origin, ca: null };
}
