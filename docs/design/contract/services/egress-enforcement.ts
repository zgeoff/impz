import type { EgressMode } from './network-policy';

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

export interface AddressGrant {
  // the open lease of an imp in "box"
  readonly leaseID: string;
  readonly addresses: readonly string[];
  readonly expiresAtMs: number;
}

export interface LeaseRules {
  readonly leaseID: string;
  readonly mode: EgressMode;
  readonly cidrs: readonly string[];
}

export interface GatewayPorts {
  readonly broker: number;
  readonly resolver: number;
}

export interface ForwarderPolicy {
  readonly subnet: string;
  readonly dnsServers: readonly string[];
  readonly gatewayPorts: GatewayPorts;
  readonly privateRanges: readonly string[];

  // with the operator's own denies and the ranges that the host is connected to
  readonly publicDenyRanges: readonly string[];
  readonly leases: readonly LeaseRules[];

  // two lease IDs that share a private network
  readonly peerPairs: readonly (readonly [string, string])[];
  readonly grants: readonly AddressGrant[];
}

// a driver: nftables on Linux, imp-net on macOS
export interface EgressEnforcement {
  // replaces the whole table, or changes nothing
  readonly apply: (policy: ForwarderPolicy) => Promise<EnforcementResult>;
  readonly allow: (grant: AddressGrant) => Promise<EnforcementResult>;

  // every connection of the lease, or only those with one peer
  readonly flush: (leaseID: string, peerLeaseID?: string) => Promise<EnforcementResult>;
}
