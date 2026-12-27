import type { PublicPart } from '@impz/api/public';
import * as z from 'zod';

export const PUBLIC = {
  impFields: {
    inner: z
      .object({
        up: z.boolean(),
        restarts: z.int().nonnegative(),
        lastError: z.string().optional(),
      })
      .optional(),
  },
} as const satisfies PublicPart;
