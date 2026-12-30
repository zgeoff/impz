import type * as z from 'zod';

// the schemas that mark an imp reference, from the same copy of the API the procedure imports
export interface TargetSchemas {
  readonly ImpRefSchema: z.ZodType;
  readonly NameSchema: z.ZodType;
}
