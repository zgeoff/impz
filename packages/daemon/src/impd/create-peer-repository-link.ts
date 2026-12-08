import type { PeerTarget } from '../imp-ops/artifact-sets/create-peer-repository';
import type { ArtifactRepository } from '../imp-ops/artifact-sets/types';

export interface PeerRepositoryLink {
  readonly attach: (connect: (target: PeerTarget) => ArtifactRepository) => void;
  readonly connect: (target: PeerTarget) => ArtifactRepository;
}

// The imps are built before the moves, which hold the signer that a peer read needs, so the sets
// reach the peer repository through this link.
export function createPeerRepositoryLink(): PeerRepositoryLink {
  let attached: ((target: PeerTarget) => ArtifactRepository) | null = null;

  return {
    attach: (connect) => {
      attached = connect;
    },
    connect: (target) => {
      if (attached === null) {
        throw new Error('a peer set was read before the moves were built');
      }

      return attached(target);
    },
  };
}
