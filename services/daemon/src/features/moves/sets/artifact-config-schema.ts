import * as z from 'zod';
import { PartNameSchema } from '../../../core/files/artifacts/part-name-schema';
import { ArtifactKindSchema } from './artifact-kind-schema';
import { DigestSchema } from './digest-schema';

export const ArtifactConfigSchema = z.object({
  kind: ArtifactKindSchema,
  parts: z.array(PartNameSchema),
  parentDigest: DigestSchema.nullable(),
  meta: z.json().nullable(),
});
