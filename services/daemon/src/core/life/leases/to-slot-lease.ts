import * as z from 'zod';
import type { SlotLeases } from '../../../platform/db/db';
import { AttachmentSchema } from '../../drivers/network/attachment-schema';
import { GuestLinkSchema } from '../../drivers/network/guest-link-schema';
import type { SlotLease } from '../../drivers/network/slot-lease';

const StateSchema = z.enum(['claiming', 'open', 'retiring']);

type LeaseRow = Omit<SlotLeases, 'slot'> & { readonly slot: number };

export function toSlotLease(row: Readonly<LeaseRow>): SlotLease {
  return {
    slot: row.slot,
    impId: row.imp_id,
    leaseId: row.lease_id,
    state: StateSchema.parse(row.state),
    outsideIp: row.outside_ip,
    outsideIp6: row.outside_ip6,
    link: GuestLinkSchema.parse(JSON.parse(row.link)),
    attachment: AttachmentSchema.parse(JSON.parse(row.attachment)),
  };
}
