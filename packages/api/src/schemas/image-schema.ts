import * as z from 'zod';
import { GuestArchSchema } from './guest-arch-schema';
import { NameSchema } from './name-schema';

export const ImageSourceSchema = z.enum(['oci', 'imp']);

export const ImageSchema = z.object({
  id: z.string(),
  name: NameSchema,
  ref: z.string(),
  digest: z.string(),
  source: ImageSourceSchema,
  createdAt: z.date(),
  sizeBytes: z.int().nonnegative(),

  // An impd older than guest architectures sends none, and only builds x86_64.
  arch: GuestArchSchema.default('x86_64'),

  // An impd older than image pins sends no pin, and pins nothing.
  pinned: z.boolean().default(false),

  // sorted; an impd older than image aliases sends none
  aliases: z.array(NameSchema).default([]),
});

export type Image = z.infer<typeof ImageSchema>;

export type ImageSource = z.infer<typeof ImageSourceSchema>;
