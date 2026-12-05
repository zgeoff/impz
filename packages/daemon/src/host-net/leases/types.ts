import type { Duplex } from 'node:stream';
import type { GuestLink, SlotLease } from '../../platform/db/slot-lease';

export type { GuestLink, NetAttachment, SlotLease } from '../../platform/db/slot-lease';

export interface SlotClaim {
  readonly slot: number;
  readonly impId: string;
  readonly link: GuestLink;

  // 'claiming' admits traffic only on the guest agent's vsock, for a restore that takes a new
  // identity
  readonly state: 'open' | 'claiming';
}

// Each network service registers one at composition, so releaseSlot never imports a layer above
// host-net.
export interface LeaseDrain {
  readonly name: string;

  // idempotent
  readonly drain: (lease: SlotLease) => Promise<void>;
}

export interface GuestNetwork {
  // idempotent for the same impId; fails when the slot holds a lease of another imp
  readonly setupSlot: (claim: SlotClaim) => Promise<SlotLease>;

  // at impd start: loads the open leases that findLease returns, and recreates the missing host
  // tap of each lease whose imp runs
  readonly ensureSlots: () => Promise<void>;

  // idempotent; resumes after a restart
  readonly releaseSlot: (lease: SlotLease) => Promise<void>;
  readonly openLease: (lease: SlotLease) => Promise<void>;

  // 'open' leases only; outsideIp matches the slot's IPv4 or its IPv6 outside address, which the
  // caller writes in the form that formatIpv6 writes
  readonly findLease: (
    by: { readonly slot: number } | { readonly outsideIp: string } | { readonly leaseId: string },
  ) => SlotLease | null;
  readonly dialGuest: (lease: SlotLease, port: number) => Promise<Duplex>;
}

export type { GatewayPorts } from '../net/build-netns-ruleset';
