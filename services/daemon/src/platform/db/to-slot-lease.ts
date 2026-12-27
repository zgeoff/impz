import type { Selectable } from 'kysely';
import * as z from 'zod';
import { AttachmentSchema } from '../attachment-schema';
import { GuestLinkSchema } from '../guest-link-schema';
import type { DB } from './db';
import type { SlotLease } from './slot-lease';

const StateSchema = z.enum(['claiming', 'open', 'retiring']);

type LeaseRow = Selectable<DB['slot_leases']>;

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
