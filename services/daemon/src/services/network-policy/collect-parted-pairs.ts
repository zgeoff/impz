import type { ImpID } from '../../core/tables/types';

interface Membership {
  readonly impID: ImpID;
  readonly network_id: string;
}

interface Leave {
  readonly networkID: string;
  readonly impIDs: readonly ImpID[];
}

export type ImpPair = readonly [ImpID, ImpID];

// The pairs that share no network any more once these imps have left this one. The memberships are
// those before the leave, of every imp on the network.
export function collectPartedPairs(memberships: readonly Membership[], leave: Leave): ImpPair[] {
  const others = new Map<ImpID, Set<string>>();

  for (const membership of memberships) {
    const networks = others.get(membership.impID) ?? new Set<string>();

    others.set(membership.impID, networks);

    if (membership.network_id !== leave.networkID) {
      networks.add(membership.network_id);
    }
  }

  const members = memberships
    .filter((membership) => membership.network_id === leave.networkID)
    .map((membership) => membership.impID)
    .toSorted();

  const leaving = new Set(leave.impIDs);

  const hasOtherNetwork = (first: ImpID, second: ImpID): boolean =>
    [...(others.get(first) ?? [])].some((networkID) => others.get(second)?.has(networkID) === true);

  return members.flatMap((first, index) =>
    members
      .slice(index + 1)
      .filter((second) => leaving.has(first) || leaving.has(second))
      .filter((second) => !hasOtherNetwork(first, second))
      .map((second): ImpPair => [first, second]),
  );
}
