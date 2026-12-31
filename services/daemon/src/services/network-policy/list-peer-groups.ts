import type { NetworkPeer } from './build-ruleset';
import type { NetworkMember } from './types';

export function listPeerGroups(members: readonly NetworkMember[]): NetworkPeer[][] {
  const byNetwork = Map.groupBy(members, (member) => member.network);

  return [...byNetwork.values()].map((group) =>
    group.map((member) => ({ tap: `imp${String(member.slot)}`, guestIp: member.guestIp })),
  );
}
