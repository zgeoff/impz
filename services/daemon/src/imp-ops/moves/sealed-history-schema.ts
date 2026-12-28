import * as z from 'zod';
import { CheckpointIdentitySchema } from '../../platform/db/checkpoint-identity-schema';

const SealedCheckpointSchema = z.object({
  label: z.string().nullable(),
  createdAtMs: z.int(),
  identity: CheckpointIdentitySchema,
  diskBytes: z.int().positive(),
});

// The checkpoint history that a sender's `seal` wrote for a move over a set: its artifact, each
// checkpoint oldest first as the header lists it, and the bytes of the deltas, each rounded up to
// 1 MiB, as the receiver's room counts them.
export const SealedHistorySchema = z.object({
  artifactId: z.string(),
  checkpoints: z.array(SealedCheckpointSchema).min(1),
  checkpointBytes: z.int().nonnegative(),
});

export type SealedHistory = z.infer<typeof SealedHistorySchema>;
