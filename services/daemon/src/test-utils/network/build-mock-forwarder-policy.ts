import type { ForwarderPolicy } from '../../services/network-policy/egress-enforcement';

// A policy that names no lease, on a host with no routes.
export function buildMockForwarderPolicy(
  overrides: Partial<ForwarderPolicy> = {},
): ForwarderPolicy {
  return {
    subnet: '10.66.0.0/16',
    dnsServers: [],
    resolverPort: 7053,
    hostTCPPorts: [],
    privateRanges: [],
    publicDenyRanges: [],
    uplinks: { ipv4: [], ipv6: [] },
    leases: [],
    peerGroups: [],
    grants: [],
    maxAddresses: 4096,
    ...overrides,
  };
}
