import * as z from 'zod';
import { AnnotationsSchema } from '../../features/moves/sets/annotations-schema';
import { DigestSchema } from '../../features/moves/sets/digest-schema';
import { PartNameSchema } from '../../vm/storage/artifacts/part-name-schema';
import { ArtifactKindSchema } from './artifact-kind-schema';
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

  // the `part_digests` text to store; a plan that an older impd stored lacks it
  partDigests: z.string().nullable().default(null),

  // false for an ID that is stored here with the same digest
  isNew: z.boolean(),
});

// what a fetch's stage step hands to its commit step
export const FetchPlanSchema = z.object({
  artifacts: z.array(PlannedArtifactSchema),

  // the annotations of the index that the plan read, which the fetch's caller reads
  annotations: AnnotationsSchema.default({}),
});

export type FetchPlan = z.infer<typeof FetchPlanSchema>;
