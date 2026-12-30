import type { Operation } from '@impz/durable';
import * as z from 'zod';
import type { BootFailure } from './types';

const BootFailureSchema = z.object({
  code: z.string(),
  message: z.string(),
  keepsImp: z.boolean(),
});

// how the boot of this create failed, or null while no boot of it has
export function findBootFailure(operation: Readonly<Operation>): BootFailure | null {
  const boot = operation.steps.find((step) => step.name === 'boot');

  return boot?.hasUndoRecord === true ? BootFailureSchema.parse(boot.undoRecord) : null;
}
