import * as z from 'zod';
import { GuestLinkSchema } from '../drivers/network/guest-link-schema';

export const SavedMemoryNotesSchema = z.strictObject({
  version: z.literal(1),
  host: z.record(z.string(), z.json()),
  guestLink: GuestLinkSchema.nullable(),
  systemDrive: z.string().regex(/^(?:sha256:)?[a-f\d]{64}$/v),
  diskPath: z.string().startsWith('/'),
  pages: z.enum(['host', 'huge']),
  ramMib: z.int().nonnegative(),
  pluggedMib: z.int().nonnegative().nullable(),
});
