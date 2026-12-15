import * as z from 'zod';
import { HostKeySchema, TrustedHostNameSchema } from './host-key-schema';
import { ImpRefSchema } from './imp-ref-schema';

export const MoveStateSchema = z.enum(['sending', 'moved', 'receiving']);

export type MoveState = z.infer<typeof MoveStateSchema>;

const WarmHostShape = {
  firecrackerVersion: z.string(),
  snapshotVersion: z.string(),
  hostKernel: z.string(),
  cpuModel: z.string(),
  cpuFlags: z.string(),
  dataDir: z.string(),
  storage: z.enum(['xfs', 'zfs']),
  subnet: z.string(),
  slotCount: z.int().positive(),
  brokerPort: z.int().positive(),
  dns: z.array(z.string()).readonly(),
};

// A move header, which an older or newer impd writes, reads the lenient schemas; a procedure's input
// reads the strict ones, built from the same shapes.
export const WarmHostSchema = z.object(WarmHostShape);
const WarmHostInputSchema = z.strictObject(WarmHostShape);

export type WarmHost = z.infer<typeof WarmHostSchema>;

const WarmMoveSnapshotShape = {
  firecrackerVersion: z.string(),
  snapshotVersion: z.string(),
  hostKernel: z.string(),

  cpuModel: z.string().nullable(),
  cpuFlags: z.string().nullable(),
  ipv6Prefix: z.string().nullable(),
};

const WARM_MOVE_HOST_KEYS = {
  dataDir: true,
  storage: true,
  subnet: true,
  brokerPort: true,
  dns: true,
} as const;

const WarmMoveShape = {
  slot: z.int().nonnegative(),
  egressMode: z.string(),
};

export const WarmMoveSchema = z.object({
  ...WarmMoveShape,
  snapshot: z.object(WarmMoveSnapshotShape),
  host: WarmHostSchema.pick(WARM_MOVE_HOST_KEYS),
});

export const WarmMoveInputSchema = z.strictObject({
  ...WarmMoveShape,
  snapshot: z.strictObject(WarmMoveSnapshotShape),
  host: WarmHostInputSchema.pick(WARM_MOVE_HOST_KEYS),
});

export type WarmMove = z.infer<typeof WarmMoveSchema>;

// A host's issuer, as `hosts.readKey` gives it
export const MoveIssuerSchema = HostKeySchema.shape.kid;

// A move over a set: `to` is the issuer of a host that this one trusts, or the name it was trusted
// under, and the call opens the move on it, sends the set, and answers once the target has
// committed
export const MoveSendInputSchema = z.strictObject({
  name: ImpRefSchema,
  to: z.union([MoveIssuerSchema, TrustedHostNameSchema]),
});

// the phase of the sender's ticket of a move over a set
const MoveSetPhaseSchema = z.enum(['open', 'fetched', 'accepted', 'committed']);

export const MoveSetSentSchema = z.object({
  ticketId: z.string(),
  phase: z.literal('committed'),
});

export type MoveSetSent = z.infer<typeof MoveSetSentSchema>;

// The sender's ticket of a move over a set, with the outcome that it has on record
const MoveSetStatusSchema = z.object({
  ticketId: z.string(),
  phase: MoveSetPhaseSchema,
  outcome: z.enum(['moved', 'aborted']).nullable(),

  // the receiver's issuer; an older sender gives none
  peer: z.string().optional(),
});

// The receiver's ticket of a move over a set, which a staged imp names
const MoveReceiveStatusSchema = z.object({
  ticketId: z.string(),

  // the sender's issuer, null once this host no longer records it
  peer: z.string().nullable(),
});

export const MoveStatusSchema = z.object({
  state: MoveStateSchema.nullable(),

  // present for a move over a set, which has a ticket on the sender
  set: MoveSetStatusSchema.nullable().optional(),

  // present on the receiver of a move over a set, while it holds the staged imp
  receive: MoveReceiveStatusSchema.nullable().optional(),
});

export type MoveStatus = z.infer<typeof MoveStatusSchema>;
