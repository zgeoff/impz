import { ImpChangeReasonSchema } from '@impz/api';
import type { StoredEvent as StoredRow } from '@impz/durable';
import { P, match } from 'ts-pattern';
import * as z from 'zod';

export interface LifeEvent {
  readonly kind: string;
  readonly imp: { readonly name: string } | null;
  readonly body: unknown;
}

const ChangeSchema = z.object({
  imp: z.object({ name: z.string() }),
  reason: ImpChangeReasonSchema,
  detail: z.unknown().optional(),
});

// The rows that impd writes about an imp's life and the host's memory, as the core's own events
// give them. Null for a row about something else.
export function toLifeEvent(row: Pick<StoredRow, 'kind' | 'payload'>): LifeEvent | null {
  return match(row.kind)
    .returnType<LifeEvent | null>()
    .with('ImpAdded', () => ({ kind: 'created', imp: null, body: {} }))
    .with('ImpRemoved', () => ({ kind: 'removed', imp: null, body: {} }))
    .with('ImpChanged', () => {
      const parsed = ChangeSchema.safeParse(row.payload);

      return parsed.success
        ? { kind: parsed.data.reason, imp: parsed.data.imp, body: parsed.data.detail ?? {} }
        : { kind: 'Unreadable', imp: null, body: {} };
    })
    .with('GovernorDecision', (kind) => ({ kind, imp: null, body: row.payload }))
    .with('CheckpointAdded', 'CheckpointRemoved', 'AgentExec', 'core.event', () => null)
    .with(P.string.startsWith('operation.'), () => null)
    .otherwise(() => ({ kind: 'Unreadable', imp: null, body: {} }));
}
