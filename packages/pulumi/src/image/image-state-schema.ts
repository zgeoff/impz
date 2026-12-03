import * as z from 'zod';
import { ImageInputsSchema } from './image-inputs-schema';

export const ImageStateSchema = ImageInputsSchema.extend({
  digest: z.string(),
  contextDigest: z.string().optional(),
});
