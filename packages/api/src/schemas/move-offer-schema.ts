import * as z from 'zod';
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

// What a sender asks of a receiver to open a move over a set: the imp's name, the project it sits
// in, the bytes of data the move transfers, and the length of the disk, which a sparse disk holds
// far less than.
export const MoveOpenSchema = z.strictObject({
  name: NameSchema,
  project: ProjectNameSchema.nullable(),
  bytes: z.int().nonnegative(),
  diskBytes: z.int().positive(),
});

export type MoveOpen = z.infer<typeof MoveOpenSchema>;

// The ticket that the receiver minted, and when it drops the ticket unless it has read the set
export const MoveOpenReplySchema = z.object({
  ticket: z.string(),
  firstReadByMs: z.int().nonnegative(),
});

export type MoveOpenReply = z.infer<typeof MoveOpenReplySchema>;
