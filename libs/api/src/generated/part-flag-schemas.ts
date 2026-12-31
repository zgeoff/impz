import * as z from 'zod';

export const partFlagSchemas = {
  backups: z.boolean().optional(),
  memoryForks: z.boolean().optional(),
  leases: z.boolean().optional(),
};
