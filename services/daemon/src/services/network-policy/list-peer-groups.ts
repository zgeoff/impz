import type { NetworkMember, SlotView } from './types';

// The lease IDs on each network. A member with no rules of its own is left out.
export function listPeerGroups(
  members: readonly NetworkMember[],
  views: ReadonlyMap<number, SlotView>,
): string[][] {
  const held = members.flatMap((member) => {
    const view = views.get(member.slot);

    return view === undefined ? [] : [{ network: member.network, leaseID: view.leaseID }];
  });

  const byNetwork = Map.groupBy(held, (member) => member.network);

  return [...byNetwork.values()].map((group) => group.map((member) => member.leaseID));
}
