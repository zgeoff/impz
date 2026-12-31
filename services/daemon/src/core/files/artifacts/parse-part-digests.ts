import * as z from 'zod';
import type { PartName } from '../../../vm/storage/types';
import { PartNameSchema } from './part-name-schema';

const PartDigestSchema = z.object({ digest: z.string(), sizeBytes: z.int().nonnegative() });

const PartDigestsSchema = z.object({
  configDigest: z.string(),
  parts: z.partialRecord(PartNameSchema, PartDigestSchema),
});

export type PartDigests = Readonly<{
  configDigest: string;
  parts: Readonly<
    Partial<Record<PartName, { readonly digest: string; readonly sizeBytes: number }>>
  >;
}>;

// The digests that a row stores, or null for a row that stores none or lacks a part.
export function parsePartDigests(
  text: string | null,
  parts: readonly PartName[],
): PartDigests | null {
  if (text === null) {
    return null;
  }

  const parsed = PartDigestsSchema.parse(JSON.parse(text));

  return parts.every((part) => parsed.parts[part] !== undefined) ? parsed : null;
}
