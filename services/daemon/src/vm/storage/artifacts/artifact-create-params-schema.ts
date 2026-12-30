import * as z from 'zod';

const ArtifactKindSchema = z.enum([
  'image',
  'template',
  'checkpoint',
  'sleep',
  'boot-template',
  'move-disk',
  'system-drive',
  'checkpoint-history',
  'backup',
  'watchdog',
]);

const ImpDiskSourceSchema = z.object({ kind: z.literal('imp-disk'), impId: z.string() });

const TarSourceSchema = z.object({
  kind: z.literal('tar'),
  path: z.string(),

  // the image's OCI config, which the rootfs and the artifact's `config.json` take
  config: z.json().nullable(),
});

const FilesSourceSchema = z.object({
  kind: z.literal('files'),
  parts: z.object({ disk: z.string() }),
});

const OriginSchema = z.object({ impId: z.string() });

const TagSchema = z.object({
  scope: z.string(),
  name: z.string(),

  // an image's name tag takes the ref of the add that wrote it
  ref: z.string().nullable(),
});

export const ArtifactCreateParamsSchema = z.object({
  artifactId: z.string(),
  kind: ArtifactKindSchema,
  origin: OriginSchema.nullable(),
  parentId: z.string().nullable(),
  source: z.discriminatedUnion('kind', [ImpDiskSourceSchema, TarSourceSchema, FilesSourceSchema]),

  // a file that the artifact keeps as `config.json`, beside its parts
  configPath: z.string().nullable(),
  sourceDigest: z.string().nullable(),
  createdAtMs: z.number().nullable(),
  meta: z.json().nullable(),
  tag: TagSchema.nullable(),
  holder: z.string().nullable(),
});
