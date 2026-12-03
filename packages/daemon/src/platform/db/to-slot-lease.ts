import type { Selectable } from 'kysely';
import * as z from 'zod';
import type { DB } from './db';
import type { SlotLease } from './slot-lease';

const GuestLinkSchema = z.strictObject({
  ip: z.string(),
  gateway: z.string(),
  mac: z.string(),
  gatewayMac: z.string(),
  ip6: z.string().nullable(),
  gateway6: z.string().nullable(),
});

const AttachmentSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('netns'),
    netns: z.string(),
    tap: z.string(),
    hostIf: z.string(),
  }),
  z.strictObject({ kind: z.literal('host-tap'), tap: z.string() }),
  z.strictObject({ kind: z.literal('datagram'), slot: z.number(), attachSocket: z.string() }),
]);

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
