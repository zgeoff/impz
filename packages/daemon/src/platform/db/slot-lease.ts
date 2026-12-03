export interface GuestLink {
  readonly ip: string;
  readonly gateway: string;
  readonly mac: string;
  readonly gatewayMac: string;
  readonly ip6: string | null;
  readonly gateway6: string | null;
}

export type NetAttachment =
  | {
      readonly kind: 'netns';
      readonly netns: string;
      readonly tap: string;
      readonly hostIf: string;
    }
  | { readonly kind: 'host-tap'; readonly tap: string }
  | { readonly kind: 'datagram'; readonly slot: number; readonly attachSocket: string };

export type LeaseState = 'claiming' | 'open' | 'retiring';

// Stored in the slot_leases table, so a lease survives an impd restart while VMs keep running.
export interface SlotLease {
  readonly slot: number;
  readonly impId: string;
  readonly leaseId: string;
  readonly state: LeaseState;
  readonly outsideIp: string;
  readonly outsideIp6: string | null;
  readonly link: GuestLink;
  readonly attachment: NetAttachment;
}
