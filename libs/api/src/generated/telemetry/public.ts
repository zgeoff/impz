import type { PublicPart } from '@impz/api/public';
import * as z from 'zod';

export const PUBLIC = {
  impFields: {
    resources: z
      .object({
        wakeCount: z.int().nonnegative(),
        awakeMs: z.int().nonnegative(),

        // left out until impd has looked at the VM that the imp has now
        sample: z
          .object({
            measuredAt: z.date(),

            // of one core, between the last two looks; left out after the first
            cpuPercent: z.number().nonnegative().optional(),
            cpuThrottledMs: z.int().nonnegative(),

            // counted from the guest's side: rx is what it received, tx what it sent
            netRxBytes: z.int().nonnegative(),
            netTxBytes: z.int().nonnegative(),
          })
          .optional(),
      })
      .optional(),
  },
} as const satisfies PublicPart;
