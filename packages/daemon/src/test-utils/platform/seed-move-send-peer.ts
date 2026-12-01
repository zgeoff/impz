import { updateMoveSend } from '../../platform/db/read-move-send';
import type { SeedDeps } from './types';

interface MoveSendPeerInput {
  readonly peerUrl: string;
  readonly ticket: string;
}

// A move send that has a peer and a ticket, as the offer's reply leaves it.
export function seedMoveSendPeer(
  deps: SeedDeps,
  impId: string,
  input: Readonly<MoveSendPeerInput>,
): Promise<void> {
  return updateMoveSend(deps.db, impId, { peer_url: input.peerUrl, ticket: input.ticket });
}
