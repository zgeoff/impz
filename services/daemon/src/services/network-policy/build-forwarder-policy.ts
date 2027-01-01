import { EGRESS_MODE_TRAITS } from '@impz/api';
import { formatSubnet } from '@impz/shared/addresses/parse-ipv4';
import type { Subnet } from '@impz/shared/addresses/parse-ipv4';
import type { ForwarderPolicy, RegistryAddress } from './egress-enforcement';
import { listPeerGroups } from './list-peer-groups';
import type { HostRanges } from './make-read-host-ranges';
import type { NetworkMember, SlotView } from './types';

export interface ForwarderPolicyDeps {
  readonly config: {
    readonly subnet: Subnet;
    readonly dns: readonly string[];
    readonly egressDnsPort: number;
    readonly hostTcpPorts: readonly number[];
  };

  // null on a host that gives its guests no IPv6 address
  readonly findGuestAddress6: (address: string) => string | null;
  readonly testRegistry: RegistryAddress | null;
  readonly listAddresses: (slot: number) => readonly string[];
  readonly maxAddresses: number;
}

interface PolicyRows {
  readonly views: ReadonlyMap<number, SlotView>;
  readonly members: readonly NetworkMember[];
  readonly host: HostRanges;
}

export function buildForwarderPolicy(deps: ForwarderPolicyDeps, rows: PolicyRows): ForwarderPolicy {
  const host = rows.host;
  const views = [...rows.views.values()];

  return {
    subnet: formatSubnet(deps.config.subnet),
    dnsServers: deps.config.dns,
    resolverPort: deps.config.egressDnsPort,
    hostTCPPorts: deps.config.hostTcpPorts,
    privateRanges: [...host.ranges.private4, ...host.ranges.blocked6],
    publicDenyRanges: [...host.ranges.public4, ...host.ranges.public6],
    uplinks: host.uplinks,
    leases: views.map((view) => ({
      leaseID: view.leaseID,
      slot: view.entry.slot,
      address: view.entry.guestIp,
      address6: deps.findGuestAddress6(view.entry.guestIp),
      mode: view.entry.policy.mode,
      cidrs: hasAllowList(view) ? view.rules.cidrs : [],
      testRegistry: view.entry.isBuilder ? deps.testRegistry : null,
    })),
    peerGroups: listPeerGroups(rows.members, rows.views),
    grants: views
      .filter((view) => hasAllowList(view))
      .map((view) => ({
        leaseID: view.leaseID,
        addresses: deps.listAddresses(view.entry.slot),
      })),
    maxAddresses: deps.maxAddresses,
  };
}

function hasAllowList(view: SlotView): boolean {
  return EGRESS_MODE_TRAITS[view.entry.policy.mode].hasAllowList;
}
