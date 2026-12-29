import { isRecord } from '@zgeoff/std';
import * as z from 'zod';
import { buildRefused, isRefused } from '../tables/refused';
import type { Refused } from '../tables/refused';
import { CopyPartsSchema } from './copy-parts-schema';
import { DefinitionSchema } from './definition-schema';
import { exportImp } from './export-imp';
import type { ImpCopy } from './export-imp';
import type { CopyPath } from './field-rules';
import { toLegacyCopy } from './to-legacy-copy';
import type { LegacyCopy } from './to-legacy-copy';

const LeftSchema = z.strictObject({ what: z.string(), why: z.string() });
const JsonSchema = z.json();

const PartsSchema = z
  .custom<Record<string, unknown>>(isRecord)
  .refine((parts) => Object.values(parts).every((value) => JsonSchema.safeParse(value).success));

const CopySchema = z.strictObject({
  version: z.literal(1),
  path: z.enum(['twin', 'same', 'kept']),
  definition: DefinitionSchema.strict(),
  parts: PartsSchema,
  left: z.array(LeftSchema),
});

export function parseCopy<P extends CopyPath>(
  path: P,
  source: LegacyCopy | { readonly json: unknown },
): ImpCopy<P> | Refused {
  const legacy = 'json' in source ? null : toLegacyCopy(source);

  if (legacy !== null && isRefused(legacy)) {
    return legacy;
  }

  const stored = 'json' in source ? source.json : legacy;
  const parsed = CopySchema.safeParse(stored);

  if (!parsed.success || parsed.data.path !== path) {
    return buildRefused('UNREADABLE_COPY', 'Check the copy version, path and fields.');
  }

  const parts = parsed.data.parts;
  const known = CopyPartsSchema.strip().safeParse(parts);

  if (!known.success) {
    return buildRefused('UNREADABLE_COPY', 'Check the saved parts of the imp.');
  }

  const missing = Object.keys(parts).filter((name) => !Object.hasOwn(CopyPartsSchema.shape, name));

  return exportImp(path, parsed.data.definition, known.data, [
    ...parsed.data.left,
    ...missing.map((what) => ({ what, why: 'This host does not have this part.' })),
  ]);
}
