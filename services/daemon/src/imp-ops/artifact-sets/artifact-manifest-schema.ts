import * as z from 'zod';
import { DigestSchema } from '../../features/moves/sets/digest-schema';
import { CONFIG_MEDIA_TYPE, MANIFEST_MEDIA_TYPE } from '../../vm/storage/artifacts/constants';

const LayerSchema = z.object({
  mediaType: z.string(),
  digest: DigestSchema,
  size: z.int().nonnegative(),
});

const ConfigDescriptorSchema = LayerSchema.extend({ mediaType: z.literal(CONFIG_MEDIA_TYPE) });

export const ArtifactManifestSchema = z.object({
  schemaVersion: z.literal(2),
  mediaType: z.literal(MANIFEST_MEDIA_TYPE),
  artifactType: z.string(),
  config: ConfigDescriptorSchema,
  layers: z.array(LayerSchema),
});
