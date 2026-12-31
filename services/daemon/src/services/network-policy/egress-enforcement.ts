import type { EgressMode } from '@impz/api';

interface Applied {
  readonly kind: 'applied';
}

interface NotApplied {
  readonly kind: 'refused';
  readonly reason: string;
}

// the request may have been applied
interface Unknown {
  readonly kind: 'unknown';
}

export type EnforcementResult = Applied | NotApplied | Unknown;

// A lease, and where its traffic comes from. A driver that knows a guest by its address alone can
// end the connections of a lease that has left the table.
interface LeaseSource {
  readonly leaseID: string;
  readonly address: string;
  readonly address6: string | null;
}

export interface RegistryAddress {
  readonly address: string;
  readonly port: number;
}

export interface LeaseRules extends LeaseSource {
  readonly slot: number;
  readonly mode: EgressMode;
  readonly cidrs: readonly string[];

  // a registry on this host that a public imp may reach, for tests of image builds
  readonly testRegistry: RegistryAddress | null;
}

export interface AddressGrant {
  // the lease of an imp in "box"
  readonly leaseID: string;
  readonly addresses: readonly string[];
}

// All that decides what guests may reach, so that the driver looks nothing up. A range is IPv4 or
// IPv6.
export interface ForwarderPolicy {
  readonly subnet: string;
  readonly dnsServers: readonly string[];
  readonly resolverPort: number;

  // the ports of the host that every guest may reach
  readonly hostTCPPorts: readonly number[];
  readonly privateRanges: readonly string[];

  // with the operator's own denies and the ranges that the host is connected to
  readonly publicDenyRanges: readonly string[];

  // the devices of the host's default routes, which alone take the traffic of a public imp
  readonly uplinks: { readonly ipv4: readonly string[]; readonly ipv6: readonly string[] };
  readonly leases: readonly LeaseRules[];

  // the lease IDs on each private network
  readonly peerGroups: readonly (readonly string[])[];
  readonly grants: readonly AddressGrant[];

  // how many granted addresses a lease holds at once, in each family
  readonly maxAddresses: number;
}

// the firewall of the platform
export interface EgressEnforcement {
  // replaces the whole table, or changes nothing
  readonly apply: (policy: ForwarderPolicy) => Promise<EnforcementResult>;

  // Each changes the addresses of a lease that is in the table, in the order of the calls. The
  // evicted addresses leave in the step that lets the grant's in, so a refusal changes nothing.
  readonly allow: (grant: AddressGrant, evicted?: readonly string[]) => Promise<EnforcementResult>;
  readonly withdraw: (grant: AddressGrant) => Promise<EnforcementResult>;

  // ends every connection of the source, or only those with one peer
  readonly flush: (source: LeaseSource, peer?: LeaseSource) => Promise<EnforcementResult>;
}
