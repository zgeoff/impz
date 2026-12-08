import type { OperationStep } from '@impz/durable';
import * as z from 'zod';

// the index step records the digest of the index just before it puts it
const IndexAttemptSchema = z.object({ digest: z.string() });

export type IndexProbe =
  | { readonly kind: 'written' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'read'; readonly digest: string };

// What a publish knows about its index from its steps: written, absent, or only the registry knows.
export function pickIndexProbe(steps: readonly OperationStep[]): IndexProbe {
  const index = steps.find((step) => step.name === 'index');

  if (index?.state === 'succeeded') {
    return { kind: 'written' };
  }

  if (index === undefined || !index.hasUndoRecord) {
    return { kind: 'absent' };
  }

  return { kind: 'read', digest: IndexAttemptSchema.parse(index.undoRecord).digest };
}
