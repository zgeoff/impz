import * as z from 'zod';

const ArtifactKindSchema = z.enum(['image', 'template', 'checkpoint', 'sleep', 'boot-template']);
const ImpDiskSourceSchema = z.object({ kind: z.literal('imp-disk'), impId: z.string() });
const TarSourceSchema = z.object({ kind: z.literal('tar'), path: z.string() });
const OriginSchema = z.object({ impId: z.string() });
const TagSchema = z.object({ scope: z.string(), name: z.string() });

export const ArtifactCreateParamsSchema = z.object({
  artifactId: z.string(),
  kind: ArtifactKindSchema,
  origin: OriginSchema.nullable(),
  parentId: z.string().nullable(),
  source: z.discriminatedUnion('kind', [ImpDiskSourceSchema, TarSourceSchema]),
  meta: z.json().nullable(),
  tag: TagSchema.nullable(),
  holder: z.string().nullable(),
});
