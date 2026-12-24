import type { NetworkMember } from '../../platform/db/list-networks';

// the members that stay in the same network at the same slot and address, with their names from
// the rows; a member that joins or leaves is left out
export function pickRenamedMembers(
  current: readonly NetworkMember[],
  rows: readonly NetworkMember[],
): NetworkMember[] {
  const placements = new Set(current.map((member) => formatPlacement(member)));

  return rows.filter((member) => placements.has(formatPlacement(member)));
}

function formatPlacement(member: Readonly<NetworkMember>): string {
  return `${member.network} ${member.impId} ${String(member.slot)} ${member.guestIp}`;
}
