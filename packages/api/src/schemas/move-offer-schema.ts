import * as z from 'zod';
import { WarmMoveInputSchema } from './move-status-schema';
import { NameSchema } from './name-schema';
import { ProjectNameSchema } from './project-name-schema';

export const SystemDriveSchema = z.string().regex(/^[\da-f]{64}$/v);

// the most checkpoints a move over a set carries, which keeps its history's manifest under 1 MiB
export const MAX_MOVED_CHECKPOINTS = 4096;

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

// The forms a set can carry a disk in: its image as a file, or a `zfs send` stream of its dataset,
// which only a ZFS host sends or receives.
export const MoveFormatSchema = z.enum(['disk', 'zfs-stream']);

export type MoveFormat = z.infer<typeof MoveFormatSchema>;

// What a sender asks of a receiver to open a move over a set. A sender from before checkpoints
// moved sends none of the checkpoint fields, and its set carries no checkpoints.
export const MoveOpenSchema = z
  .strictObject({
    name: NameSchema,
    project: ProjectNameSchema.nullable(),
    bytes: z.int().nonnegative(),
    diskBytes: z.int().positive(),
    warm: MoveOpenWarmSchema.optional(),
    formats: z.array(MoveFormatSchema).min(1),
    streamBytes: z.int().positive().optional(),
    checkpoints: z.int().nonnegative().max(MAX_MOVED_CHECKPOINTS).default(0),
    checkpointBytes: z.int().nonnegative().default(0),
    maxCheckpointDiskBytes: z.int().nonnegative().default(0),
  })
  .refine((open) => !open.formats.includes('zfs-stream') || open.streamBytes !== undefined, {
    message: 'a move that offers a zfs-stream gives its streamBytes',
    path: ['streamBytes'],
  });

export type MoveOpen = z.infer<typeof MoveOpenSchema>;

// what a sender writes, before the receiver's parse fills in its defaults
export type MoveOpenRequest = z.input<typeof MoveOpenSchema>;

// The ticket that the receiver minted, when it drops the ticket unless it has read the set,
// whether the set must carry the system drive of a warm move, and the form of the disk it picked
export const MoveOpenReplySchema = z.object({
  ticket: z.string(),
  firstReadByMs: z.int().nonnegative(),
  needsSystemDrive: z.boolean().default(false),
  format: MoveFormatSchema,
});

export type MoveOpenReply = z.infer<typeof MoveOpenReplySchema>;
