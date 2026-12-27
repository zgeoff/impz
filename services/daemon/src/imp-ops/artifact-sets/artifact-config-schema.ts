import * as z from 'zod';
import { DigestSchema } from '../../features/moves/sets/digest-schema';
import { PartNameSchema } from '../../vm/storage/artifacts/part-name-schema';
import { ArtifactKindSchema } from './artifact-kind-schema';

export const ArtifactConfigSchema = z.object({
  kind: ArtifactKindSchema,
  parts: z.array(PartNameSchema),
  parentDigest: DigestSchema.nullable(),
  meta: z.json().nullable(),
});
