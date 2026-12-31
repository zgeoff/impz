import { isRefused } from '../../core/tables/refused';
import { parsePeerOrigin } from '../../features/moves/trust/parse-peer-origin';
import type { PeerRanges } from '../../host-net/net/build-peer-ranges';
import { ImpdError } from '../../platform/errors/impd-error';

// Returns the URL of a host's impd as its bare origin when it is a credential-free literal tailnet
// address with no path, and refuses any other. A trust and each dial of a move both check it.
export function requireHostUrl(ranges: Pick<PeerRanges, 'isAllowed'>, url: string): string {
  const origin = parsePeerOrigin(url, ranges.isAllowed);

  if (isRefused(origin)) {
    throw new ImpdError('BAD_REQUEST', { message: origin.message });
  }

  return origin;
}
