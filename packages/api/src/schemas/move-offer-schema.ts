import * as z from 'zod';
import { WarmMoveInputSchema } from './move-status-schema';
import { NameSchema } from './name-schema';
import { ProjectNameSchema } from './project-name-schema';

export const SystemDriveSchema = z.string().regex(/^[\da-f]{64}$/v);

export const MoveOfferSchema = z.strictObject({
  imageDigest: z.string(),
  receivedImageDigest: z.string().nullable().default(null),
  systemDrive: SystemDriveSchema.optional(),
});

export type MoveOffer = z.input<typeof MoveOfferSchema>;

// An older target leaves out each field it predates, so the source reads a missing one as false.
export const MoveOfferReplySchema = z.object({
  needsImage: z.boolean(),
  needsSystemDrive: z.boolean().default(false),
  storage: z.enum(['xfs', 'zfs']),
  keepsMaxMemory: z.boolean().default(false),
  keepsLeases: z.boolean().default(false),
  keepsPublicEgress: z.boolean().default(false),
  keepsBackupOff: z.boolean().default(false),
});

export type MoveOfferReply = z.infer<typeof MoveOfferReplySchema>;

export const MoveCommitReplySchema = z.object({
  isCommitted: z.boolean(),

  // the imp the answer is about, so a source destroys its copy only of the imp it sent
  impId: z.string().optional(),
});

export type MoveCommitReply = z.infer<typeof MoveCommitReplySchema>;

// The part of an open call that moves a sleeping imp with its memory: the sender's slot and the
// facts the receiver compares with its own host, the lengths of the memory's two files and the
// data the memory holds, and the system drive that the snapshot reopens.
export const MoveOpenWarmSchema = z.strictObject({
  move: WarmMoveInputSchema,
  vmstateBytes: z.int().positive(),
  memBytes: z.int().positive(),
  memDataBytes: z.int().nonnegative(),
  systemDrive: z.strictObject({ sha256: SystemDriveSchema, bytes: z.int().positive() }),
});

export type MoveOpenWarm = z.infer<typeof MoveOpenWarmSchema>;

// What a sender asks of a receiver to open a move over a set: the imp's name, the project it sits
// in, the bytes of data the move transfers, and the length of the disk, which a sparse disk holds
// far less than. A move with the imp's memory adds its warm part, and its bytes count the memory.
export const MoveOpenSchema = z.strictObject({
  name: NameSchema,
  project: ProjectNameSchema.nullable(),
  bytes: z.int().nonnegative(),
  diskBytes: z.int().positive(),
  warm: MoveOpenWarmSchema.optional(),
});

export type MoveOpen = z.infer<typeof MoveOpenSchema>;

// The ticket that the receiver minted, when it drops the ticket unless it has read the set, and
// whether the set must carry the system drive of a warm move
export const MoveOpenReplySchema = z.object({
  ticket: z.string(),
  firstReadByMs: z.int().nonnegative(),
  needsSystemDrive: z.boolean().default(false),
});

export type MoveOpenReply = z.infer<typeof MoveOpenReplySchema>;
