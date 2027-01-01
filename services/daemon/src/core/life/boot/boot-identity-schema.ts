import { FallbackSchema } from '@impz/api';
import * as z from 'zod';
import { VmIdentitySchema } from '../../../vm/sleep/vm-identity';

// What an imp's `vm.json` holds: the identity of its VM, and why that VM booted cold.
export const BootIdentitySchema = VmIdentitySchema.extend({
  bootReason: z.string().nullable(),

  // why the wake that started this boot could not use its memory; a sleep clears it
  fallback: FallbackSchema.nullable().optional(),
});

export type BootIdentity = z.infer<typeof BootIdentitySchema>;
