import * as z from 'zod';
import { ImageRefSchema } from './image-ref-schema';
import { NameSchema } from './name-schema';

export const ImageAddInputSchema = z.strictObject({
  ref: ImageRefSchema,
  name: NameSchema.optional(),
});
