import { isOneOf } from '@zgeoff/std';
import { PEER_CALLS, PEER_CALL_PREFIX, PEER_READS } from '../tickets/constants';

type PeerCall = keyof typeof PEER_CALLS;

export type PeerStep = PeerCall | 'index' | 'blob';

const CALLS = Object.keys(PEER_CALLS).filter((key): key is PeerCall => key in PEER_CALLS);

// Names the call or the read that one host sends another, or undefined for any other request.
export function readPeerStep(request: Readonly<Request>): PeerStep | undefined {
  const path = new URL(request.url).pathname;

  if (path === PEER_READS.index) {
    return 'index';
  }

  if (path.startsWith(PEER_READS.blobPrefix)) {
    return 'blob';
  }

  const call = path.slice(PEER_CALL_PREFIX.length);

  return path.startsWith(PEER_CALL_PREFIX) && isOneOf(call, CALLS) ? call : undefined;
}
