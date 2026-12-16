import type { PeerCall, PeerTarget } from '../imp-ops/artifact-sets/create-peer-repository';
import type { ArtifactRepository } from '../imp-ops/artifact-sets/types';

interface PeerReads {
  readonly connect: (target: PeerTarget) => ArtifactRepository;
  readonly readCall: (ticketId: string) => Promise<PeerCall>;
}

export interface PeerRepositoryLink {
  readonly attach: (reads: PeerReads) => void;
  readonly connect: PeerReads['connect'];
  readonly readCall: PeerReads['readCall'];
}

// The imps are built before the moves, which hold the signer that a peer read needs, so the sets
// reach the peer repository through this link.
export function createPeerRepositoryLink(): PeerRepositoryLink {
  const attached: { reads: PeerReads | null } = { reads: null };

  const requireReads = (): PeerReads => {
    if (attached.reads === null) {
      throw new Error('a peer set was read before the moves were built');
    }

    return attached.reads;
  };

  return {
    attach: (reads) => {
      attached.reads = reads;
    },
    connect: (target) => requireReads().connect(target),
    readCall: (ticketId) => requireReads().readCall(ticketId),
  };
}
