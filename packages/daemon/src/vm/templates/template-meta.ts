import * as z from 'zod';

// what a boot template's artifact keeps as its `meta`, and an older impd kept in `meta.json`
export const TemplateMetaSchema = z.object({
  buildId: z.string(),
  vcpus: z.int().positive(),
  memoryMib: z.int().positive(),
  hugePages: z.enum(['None', '2M', 'Transparent']).default('None'),
  systemDrivePath: z.string(),
});

export type TemplateMeta = z.infer<typeof TemplateMetaSchema>;

// the meta of an artifact, or null when it is not a template's
export function parseTemplateMeta(meta: unknown): TemplateMeta | null {
  const parsed = TemplateMetaSchema.safeParse(meta);

  return parsed.success ? parsed.data : null;
}
