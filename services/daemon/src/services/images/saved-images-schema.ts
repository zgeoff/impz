import { GuestArchSchema, ImageSourceSchema } from '@impz/api';
import * as z from 'zod';

// A backup stores it for good. Each name of an image is an entry of its own.
const SavedImageSchema = z
  .object({
    filesID: z.string(),
    name: z.string(),
    ref: z.string(),
    digest: z.string(),
    source: ImageSourceSchema,

    // null for an image, and for a template whose source nobody recorded
    sourceImp: z.string().nullable(),
    arch: GuestArchSchema,
    sizeBytes: z.int(),
  })
  .readonly();

export const SavedImagesSchema = z.array(SavedImageSchema).readonly();

export type SavedImage = z.infer<typeof SavedImageSchema>;
