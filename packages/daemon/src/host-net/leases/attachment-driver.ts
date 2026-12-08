import type { NetAttachment, SlotLease } from './types';

// What a lease's devices are: a host tap, or a namespace. The lease's service keeps the rows, the
// drains and the open leases, and asks the driver for the devices.
export interface AttachmentDriver {
  // whether the devices can shut a guest's network until its lease opens: a namespace can, and a
  // host tap closes nothing
  readonly canClose: boolean;

  // the attachment of a lease that a claim of the slot creates
  readonly buildAttachment: (slot: number) => NetAttachment;

  // brings up the devices of a lease; returns the lease as it stands after, which differs from
  // the one it took when a lease of an older kind moved to this driver's kind
  readonly setup: (lease: SlotLease) => Promise<SlotLease>;

  // at impd start: rebuilds the devices that a restart took
  readonly restore: (lease: SlotLease, isImpRunning: boolean) => Promise<void>;

  // loads what a lease in the state it is given admits: the lease that opens passes the state it
  // is about to have
  readonly open: (lease: SlotLease) => Promise<void>;

  readonly remove: (lease: SlotLease) => Promise<void>;
}
