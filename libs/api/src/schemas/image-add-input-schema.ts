import * as z from 'zod';
import { ImageRefSchema } from './image-ref-schema';
import { ImpRefSchema } from './imp-ref-schema';
import { NameSchema } from './name-schema';

export const ImageAddInputSchema = z.union([
  z.strictObject({ ref: ImageRefSchema, name: NameSchema.optional() }),
  z.strictObject({ imp: ImpRefSchema, name: NameSchema }),
]);
