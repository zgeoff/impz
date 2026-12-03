import * as z from 'zod';
import { MANIFEST_MEDIA_TYPE } from '../../vm/storage/artifacts/build-artifact-manifest';
import { AnnotationsSchema } from './annotations-schema';
import { INDEX_MEDIA_TYPE } from './constants';
import { DigestSchema } from './digest-schema';

const ManifestEntrySchema = z.object({
  mediaType: z.literal(MANIFEST_MEDIA_TYPE),
  digest: DigestSchema,
  size: z.int().nonnegative(),
  artifactType: z.string(),
  annotations: AnnotationsSchema,
});

export const OciIndexSchema = z.object({
  schemaVersion: z.literal(2),
  mediaType: z.literal(INDEX_MEDIA_TYPE),
  manifests: z.array(ManifestEntrySchema),
  annotations: AnnotationsSchema,
});
