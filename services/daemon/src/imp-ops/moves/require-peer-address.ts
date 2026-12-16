import { ImpdError } from '../../platform/errors/impd-error';
import { parsePeerUrlAddress } from './build-peer-ranges';
import type { PeerRanges } from './build-peer-ranges';

// Returns the peer URL when it names a literal tailnet address, and refuses any other
export function requirePeerAddress(ranges: Pick<PeerRanges, 'isAllowed'>, to: string): string {
  const address = parsePeerUrlAddress(to);

  if (address === null || !ranges.isAllowed(address)) {
    throw new ImpdError('BAD_REQUEST', {
      message: `${to}: a move goes only to a literal tailnet address`,
    });
  }

  return to;
}
