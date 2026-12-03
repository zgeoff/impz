import * as z from 'zod';
import { ArtifactKindSchema } from './artifact-kind-schema';
import { DigestSchema } from './digest-schema';
import { PartNameSchema } from './part-name-schema';

export const ArtifactConfigSchema = z.object({
  kind: ArtifactKindSchema,
  parts: z.array(PartNameSchema),
  parentDigest: DigestSchema.nullable(),
  meta: z.json().nullable(),
});
