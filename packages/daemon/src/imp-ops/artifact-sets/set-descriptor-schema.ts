import * as z from 'zod';

const SetArtifactSchema = z.object({ id: z.string(), digest: z.string() });

export const SetDescriptorSchema = z.object({
  name: z.string(),
  digest: z.string(),
  artifacts: z.array(SetArtifactSchema),
});
