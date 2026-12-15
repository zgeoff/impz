import * as z from 'zod';
import { SealedHistorySchema } from './sealed-history-schema';

// The checkpoints that a start wrote a history from before the imp stopped, oldest first, and that
// history when they had one.
export const EarlyHistorySchema = z.object({
  checkpointIds: z.array(z.string()),
  history: SealedHistorySchema.optional(),
});

export type EarlyHistory = z.infer<typeof EarlyHistorySchema>;
