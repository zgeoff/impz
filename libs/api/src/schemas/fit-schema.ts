import * as z from 'zod';
import { ImpCreateInputSchema } from './imp-create-input-schema';

export const FitInputSchema = ImpCreateInputSchema.omit({ retryKey: true });

export type FitInput = z.infer<typeof FitInputSchema>;

// a refusal that a create would meet, with its code and that code's data
const FitReasonSchema = z.object({
  code: z.string(),
  message: z.string(),
  data: z.unknown().optional(),
});

// Advice on one moment: a create may still be refused after an answer that says it fits.
export const FitSchema = z.object({
  fits: z.boolean(),
  reasons: z.array(FitReasonSchema),

  // whether idle imps would go to sleep to make room for it
  sleepsOthers: z.boolean(),

  // what the host has free now, whether or not the imp fits; below 0 while the host is over budget
  freeMemoryMib: z.int(),
  freeDiskBytes: z.int().nonnegative(),
});

export type Fit = z.infer<typeof FitSchema>;
