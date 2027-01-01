import { isOneOf } from '@zgeoff/std';
import { PEER_READS } from '../tickets/constants';
import type { PEER_CALLS } from '../tickets/constants';

type PeerCall = keyof typeof PEER_CALLS;

export type PeerStep = PeerCall | 'index' | 'blob';

const CALL_PREFIX = '/move/';
const CALLS: readonly PeerCall[] = ['check', 'open', 'accept', 'done', 'drop'];

// Names the call or the read that one host sends another, or undefined for any other request.
export function readPeerStep(request: Readonly<Request>): PeerStep | undefined {
  const path = new URL(request.url).pathname;

  if (path === PEER_READS.index) {
    return 'index';
  }

  if (path.startsWith(PEER_READS.blobPrefix)) {
    return 'blob';
  }

  const call = path.slice(CALL_PREFIX.length);

  return path.startsWith(CALL_PREFIX) && isOneOf(call, CALLS) ? call : undefined;
}
