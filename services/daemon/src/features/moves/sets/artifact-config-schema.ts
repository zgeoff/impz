import * as z from 'zod';
import { PartNameSchema } from '../../../vm/storage/artifacts/part-name-schema';
import { ArtifactKindSchema } from './artifact-kind-schema';
import { DigestSchema } from './digest-schema';

export const ArtifactConfigSchema = z.object({
  kind: ArtifactKindSchema,
  parts: z.array(PartNameSchema),
  parentDigest: DigestSchema.nullable(),
  meta: z.json().nullable(),
});
