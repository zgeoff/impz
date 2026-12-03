import * as z from 'zod';

// the kind of the durable operation that creates an artifact
export const ARTIFACT_CREATE_KIND = 'artifact.create';
const ArtifactKindSchema = z.enum(['image', 'template', 'checkpoint', 'sleep', 'boot-template']);
const ImpDiskSourceSchema = z.object({ kind: z.literal('imp-disk'), impId: z.string() });
const TarSourceSchema = z.object({ kind: z.literal('tar'), path: z.string() });
const OriginSchema = z.object({ impId: z.string() });
const TagSchema = z.object({ scope: z.string(), name: z.string() });

// What the steps need to rebuild the request after a restart. Every field is JSON.
export const ArtifactCreateParamsSchema = z.object({
  // also the storage key of the new artifact
  artifactId: z.string(),
  kind: ArtifactKindSchema,
  origin: OriginSchema.nullable(),
  parentId: z.string().nullable(),
  source: z.discriminatedUnion('kind', [ImpDiskSourceSchema, TarSourceSchema]),
  meta: z.json().nullable(),
  tag: TagSchema.nullable(),
  holder: z.string().nullable(),
});

export type ArtifactCreateParams = z.infer<typeof ArtifactCreateParamsSchema>;

export function toStageKey(operationId: string): string {
  return `new-${operationId}`;
}
