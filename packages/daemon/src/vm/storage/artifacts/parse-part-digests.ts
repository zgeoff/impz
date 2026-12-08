import * as z from 'zod';
import type { PartName } from './types';

const PartDigestsSchema = z.partialRecord(
  z.enum(['disk', 'config', 'vmstate', 'mem']),
  z.object({ digest: z.string(), sizeBytes: z.int().nonnegative() }),
);

export type PartDigests = Readonly<
  Partial<Record<PartName, { readonly digest: string; readonly sizeBytes: number }>>
>;

// The parts' digests that a row stores, or null for a row that stores none or lacks a part.
export function parsePartDigests(
  text: string | null,
  parts: readonly PartName[],
): PartDigests | null {
  if (text === null) {
    return null;
  }

  const parsed = PartDigestsSchema.parse(JSON.parse(text));

  return parts.every((part) => parsed[part] !== undefined) ? parsed : null;
}
