import type { Check, HostCheck } from '@impz/daemon/host/core/ask';
import type { Imp } from '@impz/daemon/host/core/imp';
import type { Refused } from '@impz/daemon/host/core/refused';
import type { OpenTables } from '@impz/daemon/host/core/tables';
import type { ImpID, Log, Stop, Trx } from '@impz/daemon/host/core/types';
import type { EgressEnforcement } from '@impz/daemon/host/services/network-policy/egress-enforcement';
import type { ApiPart } from '../api/api-part';
import type { Core } from '../core/core';
import type { Feature } from '../core/feature';
import type { Imps } from '../core/imps';
import type { PartValue } from '../core/part';
import type { Caller } from './types';

export type EgressMode = 'open' | 'public' | 'box' | 'none';

export interface EgressPolicy {
  readonly mode: EgressMode;

  // only for "box": names, *.suffixes, addresses and CIDRs
  readonly allow: readonly string[];
}

export interface PolicyAnswer {
  // stored, and in force for each new connection
  readonly policy: EgressPolicy;

  // null when every connection that the policy forbids has ended; else why some may still be open
  readonly stillOpen: string | null;
}

export interface PolicyValue {
  readonly policy: EgressPolicy;
  readonly networks: readonly string[];
}

export interface PrivateNetwork {
  readonly name: string;
  readonly members: readonly ImpID[];
}

export interface JoinRequest {
  readonly network: string;
  readonly by: Check;

  // so that a warning names only the peers that the caller may see, and counts the others
  readonly canSee: (imp: Imp) => boolean;
}

export interface Tunnel {
  readonly host: string;
  readonly address: string;
}

export interface PickedAddress {
  readonly address: string;
}

export interface NetworkPolicy extends Feature, ApiPart {
  readonly setPolicy: (
    id: ImpID,
    by: Check,
    policy: EgressPolicy,
  ) => Promise<PolicyAnswer | Refused>;

  // a stored value that can't be read gives mode "none"
  readonly readPolicy: (id: ImpID, trx?: Trx) => Promise<EgressPolicy>;
  readonly createNetwork: (name: string, by: HostCheck) => Promise<PrivateNetwork | Refused>;

  // its members leave it in the same commit, and their connections to each other end after it
  readonly removeNetwork: (name: string, by: HostCheck) => Promise<Refused | null>;
  readonly listNetworks: () => Promise<readonly PrivateNetwork[]>;

  // answers with warnings
  readonly join: (id: ImpID, request: JoinRequest) => Promise<readonly string[] | Refused>;
  readonly leave: (id: ImpID, by: Check, network: string) => Promise<Refused | null>;
  readonly readNetworks: (id: ImpID, trx?: Trx) => Promise<readonly string[]>;

  // for whoever creates an imp
  readonly toValue: (value: PolicyValue) => PartValue;

  // For a tunnel that leaves from the host, where the firewall can't see whose it is. Looks the name
  // up once: dial the address that comes back, and nothing else.
  readonly pickTunnelAddress: (id: ImpID, host: string) => Promise<PickedAddress | Refused>;

  // whether an open tunnel may stay, by the name and the address it was opened with
  readonly keepsTunnel: (id: ImpID, tunnel: Tunnel) => Promise<boolean>;

  // told after a narrower policy is in force, and waited for
  readonly onNarrowed: (listener: (impID: ImpID) => Promise<void>) => void;
}

export interface HostRoute {
  readonly to: string;
  readonly device: string;
  readonly isDefault: boolean;
}

// a DNS message as it came
export type DnsMessage = Uint8Array;

// null: no answer goes out
export type AnswerDns = (query: DnsMessage, sourceAddress: string) => Promise<DnsMessage | null>;

export interface PolicyAdapters {
  readonly enforcement: EgressEnforcement;

  // null when the host's routes can't be read
  readonly readRoutes: () => Promise<readonly HostRoute[] | null>;

  // returns how to close it
  readonly listenForDns: (answer: AnswerDns) => Promise<() => Promise<void>>;
  readonly askUpstream: (query: DnsMessage, signal: Stop) => Promise<DnsMessage>;
}

export interface GatewayPorts {
  readonly broker: number;
  readonly resolver: number;
}

export interface PolicySettings {
  readonly subnet: string;
  readonly dnsServers: readonly string[];
  readonly gatewayPorts: GatewayPorts;
  readonly deniedRanges: readonly string[];
}

export interface PolicyDeps {
  // no withImp, no tryWithImp and no openGuest: its queue must never wait for an imp
  readonly imps: Pick<Imps, 'listImps' | 'readImp' | 'writeImp' | 'findLease' | 'followImps'>;
  readonly transact: Core['transact'];
  readonly openTables: OpenTables;
  readonly adapters: PolicyAdapters;
  readonly settings: PolicySettings;
  readonly nowMs: () => number;
  readonly log: Log;

  // from secrets and grants
  readonly isGranted: (id: ImpID, host: string) => Promise<boolean>;

  // from access, for each answer that names members of a network
  readonly canSee: (caller: Caller, imp: Imp) => boolean;
}
