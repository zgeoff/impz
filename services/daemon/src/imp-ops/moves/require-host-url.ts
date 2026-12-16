import { HostUrlSchema } from '@impz/api';
import { ImpdError } from '../../platform/errors/impd-error';
import type { PeerRanges } from './build-peer-ranges';
import { requirePeerAddress } from './require-peer-address';

// Returns the URL of a host's impd as its bare origin when it is a credential-free literal tailnet
// address with no path, and refuses any other. A trust and each dial of a move both check it.
export function requireHostUrl(ranges: Pick<PeerRanges, 'isAllowed'>, url: string): string {
  const parsed = HostUrlSchema.safeParse(url);

  if (!parsed.success) {
    throw new ImpdError('BAD_REQUEST', {
      message:
        'a host URL is an http or https address with no credentials, path, query or fragment',
    });
  }

  return requirePeerAddress(ranges, parsed.data);
}
