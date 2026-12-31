import { pickColdBootSetup } from '../../../host-net/leases/pick-cold-boot-setup';
import { pickTemplateSetup } from '../../../host-net/leases/pick-template-setup';
import type { GuestLink } from '../../../host-net/leases/types';
import type { SlotAddress } from '../../../host-net/net/derive-slot-address';
import { updateImpAddress } from '../../../platform/db/list-imps';
import type { SlotLease } from '../../../platform/db/slot-lease';
import type { HeldRecord } from '../../turns/types';
import type { StartDependencies } from './types';

// What the guest of a cold boot attaches to: a boot template's restore takes a `claiming` lease
// that its claim opens, and the kernel's boot takes an `open` one.
export type ColdBootLeasePurpose = 'template' | 'kernel';

// Makes the imp's slot ready for a cold boot and returns the lease that the boot's VM attaches to.
export async function setUpColdBootLease(
  context: Pick<StartDependencies, 'db' | 'config' | 'egress' | 'guestNetwork'>,
  imp: HeldRecord,
  boot: Readonly<{
    purpose: ColdBootLeasePurpose;
    link: GuestLink;
    address: SlotAddress;
  }>,
): Promise<SlotLease> {
  const purpose = boot.purpose;
  const link = boot.link;
  const address = boot.address;

  const lease = await context.guestNetwork.readImpLease(imp.id);

  const setup =
    purpose === 'template'
      ? pickTemplateSetup(lease, link, address)
      : pickColdBootSetup(context.config.guestNetns !== null, lease, link, address);

  if (setup === 'replace' && lease !== null) {
    await context.guestNetwork.releaseSlot(lease);
  }

  // The guest boots on the slot's address, which a changed IMP_SUBNET moves; the host's egress
  // rules read the row's.
  const hasOldAddress = imp.ip !== address.guestIp;

  if (hasOldAddress) {
    await updateImpAddress(context.db, imp.id, address.guestIp);
  }

  // The drains clear the slot's egress rules, so the slot's firewall goes up again. A slot with
  // no lease may be one whose earlier boot released it and failed before this write.
  if (lease === null || setup === 'replace' || hasOldAddress) {
    await context.egress.addSlot(imp.slot);
  }

  if (
    lease !== null &&
    setup === 'keep' &&
    context.guestNetwork.findLease({ leaseId: lease.leaseId }) !== null
  ) {
    return lease;
  }

  // a stopped imp's open lease shuts again, so its restore claims on the namespace it kept
  if (lease !== null && setup === 'close') {
    await context.guestNetwork.closeLease(lease);

    return { ...lease, state: 'claiming' };
  }

  return context.guestNetwork.setupSlot({
    slot: imp.slot,
    impId: imp.id,
    link,
    state: purpose === 'template' ? 'claiming' : 'open',
  });
}
