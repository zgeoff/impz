import * as z from 'zod';

export const CheckpointSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  createdAt: z.date(),
  sizeBytes: z.int().nonnegative().optional(),

  diskMib: z.int().positive(),
});

export type Checkpoint = z.infer<typeof CheckpointSchema>;

// the digest is the sealed manifest's, null while the checkpoint seals
export const CheckpointDetailSchema = CheckpointSchema.extend({
  pinned: z.boolean(),
  digest: z.string().nullable(),
});

export type CheckpointDetail = z.infer<typeof CheckpointDetailSchema>;

// a pinned checkpoint that outlived its imp, so the host operator reads and releases it
export const KeptCheckpointSchema = CheckpointDetailSchema.extend({ originImpId: z.string() });

export type KeptCheckpoint = z.infer<typeof KeptCheckpointSchema>;
