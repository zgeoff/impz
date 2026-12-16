import { ImageRefSchema, NameSchema } from '@impz/api';
import * as z from 'zod';

const RefSourceSchema = z.strictObject({ ref: ImageRefSchema });

const BuildSourceSchema = z.strictObject({
  build: z.strictObject({
    context: z.string().min(1),
    dockerfile: z.string().min(1).optional(),
  }),
});

export const ImageInputsSchema = z.strictObject({
  name: NameSchema,
  source: z.union([RefSourceSchema, BuildSourceSchema]),
  pinned: z.boolean().optional(),
});
