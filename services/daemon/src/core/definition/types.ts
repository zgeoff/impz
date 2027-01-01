import type * as z from 'zod';
import type { CopyPartsSchema } from './copy-parts-schema';

export type { ImpCopy } from './export-imp';

export type CopyParts = z.output<typeof CopyPartsSchema>;

export interface Left {
  readonly what: string;
  readonly why: string;
}
