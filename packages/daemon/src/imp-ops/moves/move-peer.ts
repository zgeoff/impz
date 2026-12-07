import type { MoveCommitReply, MoveOffer, MoveOfferReply } from '@impz/api';

export interface MovePeer {
  readonly offer: (offer: MoveOffer, signal: AbortSignal) => Promise<MoveOfferReply>;
  readonly commit: () => Promise<MoveCommitReply>;
  readonly abort: () => Promise<'aborted' | 'committed' | 'unknown-ticket'>;
}

interface MovePeerTarget {
  readonly peer: string;
  readonly ticket: string;

  // the issuer of the host at `peer`, which signs each answer
  readonly issuer: string;
}

export type ConnectMovePeer = (target: MovePeerTarget) => MovePeer;
