import * as z from 'zod';
import type { TableRow } from '../../../platform/db/table-row';
import { AttachmentSchema } from '../../drivers/network/attachment-schema';
import { GuestLinkSchema } from '../../drivers/network/guest-link-schema';
import type { SlotLease } from '../../drivers/network/slot-lease';

const StateSchema = z.enum(['claiming', 'open', 'retiring']);

export function toSlotLease(row: Readonly<TableRow<'slot_leases'>>): SlotLease {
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
