import * as z from 'zod';
import { AnnotationsSchema } from '../../features/moves/sets/annotations-schema';

export const PublishedEntrySchema = z.object({
  id: z.string(),
  digest: z.string(),
  size: z.number(),
  artifactType: z.string(),
  annotations: AnnotationsSchema,
});
