import type { Operation } from '@impz/durable';
import * as z from 'zod';
import type { StuckCreate } from './types';

// the record is empty until a clean-up fails
const DiskUndoSchema = z.object({
  stuck: z.object({ code: z.string(), message: z.string(), atMs: z.number() }).optional(),
});

// how this create had ended when its clean-up first failed, or null while none has
export function findStuckCreate(operation: Readonly<Operation>): StuckCreate | null {
  const disk = operation.steps.find((step) => step.name === 'disk');

  return disk?.hasUndoRecord === true
    ? (DiskUndoSchema.parse(disk.undoRecord).stuck ?? null)
    : null;
}
