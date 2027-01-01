import type { Subnet } from '@impz/shared/addresses/parse-ipv4';
import type { ImpID, Json, SlotLease } from '../../tables/types';
import type { Prefix64 } from './derive-guest-ip6';
import type { SlotAddress } from './derive-slot-address';
import type { GuestLink, NetAttachment } from './slot-lease';

export interface DeviceOwner {
  readonly uid: number;
  readonly gid: number;
}

export interface DeviceLease extends SlotLease {
  readonly attachment: Json;
  readonly guestLink: Json | null;
  readonly owner: DeviceOwner | null;
  readonly isRunning: boolean;
}

export interface SavedLease {
  readonly lease: DeviceLease;
  readonly state: 'open' | 'shut' | 'leaving';
}

export interface NetworkDriver {
  readonly restoreAll: (leases: readonly SavedLease[]) => Promise<void>;
  readonly buildLease: (leaseID: string, id: ImpID, slot: number) => SlotLease;
  readonly setUp: (lease: DeviceLease, state: 'open' | 'shut') => Promise<void>;
  readonly openLease: (lease: DeviceLease) => Promise<void>;
  readonly shutLease: (lease: DeviceLease) => Promise<void>;
  readonly removeDevice: (
    target: Pick<SlotLease, 'leaseID' | 'impID' | 'slot'>,
    current: SavedLease,
  ) => Promise<void>;
}

export interface AttachmentDriver extends NetworkDriver {
  readonly canClose: boolean;
  readonly buildAttachment: (slot: number) => NetAttachment;
}

export interface TapDevices {
  readonly setupTap: (address: SlotAddress, owner?: DeviceOwner | null) => Promise<void>;

  readonly removeTap: (tap: string) => Promise<void>;

  // the MAC of a tap that exists, or null
  readonly readMac: (tap: string) => string | null;
}

export interface GatewayPorts {
  readonly broker: number;
  readonly resolver: number;

  // the TCP ports of a listener in the host's network namespace that guests may reach
  readonly hostTcp: readonly number[];
}

export interface NamespacePlan {
  readonly netns: string;
  readonly hostIf: string;
  readonly owner: DeviceOwner | null;
  readonly link: GuestLink;
  readonly outsideIp: string;
  readonly outsideIp6: string | null;
  readonly ports: GatewayPorts;

  // a claiming lease admits nothing from the tap
  readonly isOpen: boolean;
}

// a namespace that holds only a tap, for a guest that reaches nothing
export interface StandalonePlan {
  readonly netns: string;
  readonly tap: string;
  readonly owner: DeviceOwner | null;
  readonly gatewayIp: string;
  readonly gatewayMac: string;
  readonly prefixLength: number;
}

export interface NetnsDevices {
  // Builds the namespace again from nothing, so a half-built one never stays.
  readonly setupNamespace: (plan: NamespacePlan) => Promise<void>;

  // Loads the plan's table in place of the one that stands, as a claiming namespace opens.
  readonly writeRuleset: (plan: NamespacePlan) => Promise<void>;
  readonly setupStandalone: (plan: StandalonePlan) => Promise<void>;

  // Takes the veth's host end, and with it the routes through it, before the namespace.
  readonly removeNamespace: (netns: string, hostIf: string | null) => Promise<void>;

  // Whether the plan's namespace stands whole. The host's routes are the last step of a build, so
  // a namespace that a crash cut part way through has no route and is built again.
  readonly probeNamespace: (plan: NamespacePlan) => Promise<boolean>;
}

export interface GuestNetBytes {
  readonly rxBytes: number;
  readonly txBytes: number;
}

export type Ipv6Setting =
  | { readonly kind: 'auto' }
  | { readonly kind: 'off' }
  | { readonly kind: 'routed'; readonly prefix: Prefix64 };

export interface Ipv6Plan {
  readonly prefix: Prefix64;

  readonly nat66: boolean;
  readonly uplink: string | null;
}

export interface HostNetConfig {
  readonly portBase: number;
  readonly hostAddresses: readonly string[];
  readonly dns: readonly string[];
  readonly subnet: Subnet;
  readonly ipv6: Ipv6Setting;

  // each guest runs in a network namespace of its own; the instance names the namespaces
  readonly guestNetns: { readonly instance: string } | null;
}

export type { ImpID } from '../../tables/types';
