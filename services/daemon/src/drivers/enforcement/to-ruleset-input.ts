import type { ForwarderPolicy, LeaseRules } from '../../services/network-policy/egress-enforcement';
import type { RulesetInput } from './build-ruleset';
import { splitFamilies } from './split-families';

export function toRulesetInput(policy: ForwarderPolicy): RulesetInput {
  const leaseByID = new Map(policy.leases.map((lease) => [lease.leaseID, lease]));
  const granted = new Map(policy.grants.map((grant) => [grant.leaseID, grant.addresses]));

  const [privateRanges, blocked6] = splitFamilies(policy.privateRanges);
  const [public4, public6] = splitFamilies(policy.publicDenyRanges);

  return {
    subnet: policy.subnet,
    dnsServers: policy.dnsServers,
    privateRanges,
    blocked6,
    public4,
    public6,
    uplinks4: policy.uplinks.ipv4,
    uplinks6: policy.uplinks.ipv6,
    dnsPort: policy.resolverPort,
    hostTcpPorts: policy.hostTCPPorts,
    setSize: policy.maxAddresses,
    networks: policy.peerGroups.map((group) =>
      group.flatMap((leaseID) => {
        const lease = leaseByID.get(leaseID);

        return lease === undefined ? [] : [{ tap: buildTapName(lease), guestIp: lease.address }];
      }),
    ),
    slots: policy.leases.map((lease) => ({
      slot: lease.slot,
      tap: buildTapName(lease),
      guestIp: lease.address,
      guestIp6: lease.address6,
      mode: lease.mode,
      cidrs: lease.cidrs,
      addresses: granted.get(lease.leaseID) ?? [],
      testRegistry: lease.testRegistry,
    })),
  };
}

function buildTapName(lease: Pick<LeaseRules, 'slot'>): string {
  return `imp${String(lease.slot)}`;
}
