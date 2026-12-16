import * as z from 'zod';
import { ImageInputsSchema } from './image-inputs-schema';

// an older provider saved every field the program set, so state ignores the ones inputs refuse
export const ImageStateSchema = ImageInputsSchema.extend({
  digest: z.string(),
  contextDigest: z.string().optional(),
}).strip();
