import { ImpChangeReasonSchema } from '@impz/api';
import type { StoredEvent as StoredRow } from '@impz/durable';
import { P, match } from 'ts-pattern';
import * as z from 'zod';

export interface LifeEvent {
  readonly kind: string;
  readonly imp: { readonly name: string } | null;
  readonly body: unknown;
}

const ImpRowSchema = z.object({ imp: z.object({ name: z.string() }) });

const ChangeRowSchema = ImpRowSchema.extend({
  reason: ImpChangeReasonSchema,
  detail: z.record(z.string(), z.unknown()).default({}),
});

const UNREADABLE: LifeEvent = { kind: 'Unreadable', imp: null, body: {} };

// The rows that impd writes about an imp's life and the host's memory, as the core's own events
// give them. Null for a row about something else.
export function toLifeEvent(row: Pick<StoredRow, 'kind' | 'payload'>): LifeEvent | null {
  return match(row.kind)
    .returnType<LifeEvent | null>()
    .with('ImpAdded', () => toPresenceEvent('created', row.payload))
    .with('ImpRemoved', () => toPresenceEvent('removed', row.payload))
    .with('ImpChanged', () => {
      const parsed = ChangeRowSchema.safeParse(row.payload);

      return parsed.success
        ? { kind: parsed.data.reason, imp: parsed.data.imp, body: parsed.data.detail }
        : UNREADABLE;
    })
    .with('GovernorDecision', (kind) => ({ kind, imp: null, body: row.payload }))
    .with('CheckpointAdded', 'CheckpointRemoved', 'AgentExec', 'core.event', () => null)
    .with('MoveStarted', 'MoveAborted', 'broker.setup-failed', () => null)
    .with(P.string.startsWith('operation.'), () => null)
    .otherwise(() => UNREADABLE);
}

function toPresenceEvent(kind: 'created' | 'removed', payload: unknown): LifeEvent {
  const parsed = ImpRowSchema.safeParse(payload);

  return parsed.success ? { kind, imp: parsed.data.imp, body: {} } : UNREADABLE;
}
