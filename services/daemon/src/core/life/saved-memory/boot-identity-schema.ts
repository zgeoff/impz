import * as z from 'zod';
import { VmIdentitySchema } from '../../../vm/sleep/vm-identity';

// What an imp's `vm.json` holds: the identity of its VM, and why that VM booted cold.
export const BootIdentitySchema = VmIdentitySchema.extend({
  bootReason: z.string().nullable(),
});

export type BootIdentity = z.infer<typeof BootIdentitySchema>;
