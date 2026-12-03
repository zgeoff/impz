import * as z from 'zod';
import { ArtifactKindSchema } from './artifact-kind-schema';
import { DigestSchema } from './digest-schema';
import { PartNameSchema } from './part-name-schema';
import { TagsAnnotationSchema } from './tags-annotation-schema';

const PlannedArtifactSchema = z.object({
  id: z.string(),
  kind: ArtifactKindSchema,
  digest: DigestSchema,
  parts: z.array(PartNameSchema),
  meta: z.json().nullable(),
  parentId: z.string().nullable(),
  sizeBytes: z.int().nonnegative(),
  tags: TagsAnnotationSchema,

  // false for an ID that is stored here with the same digest
  isNew: z.boolean(),
});

// what a fetch's stage step hands to its commit step
export const FetchPlanSchema = z.object({ artifacts: z.array(PlannedArtifactSchema) });

export type FetchPlan = z.infer<typeof FetchPlanSchema>;
