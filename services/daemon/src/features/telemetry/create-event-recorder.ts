import { ImpChangeReasonSchema } from '@impz/api';
import { ROOT_CONTEXT, metrics, trace } from '@opentelemetry/api';
import { isOneOf } from '@zgeoff/std';
import { match } from 'ts-pattern';
import * as z from 'zod';
import { METER_SCOPE } from './constants';
import type { ExportedEvent } from './types';

// Every attribute of a metric comes from a closed set, never an imp's name, so the series count
// stays bounded.

const LIFE_KINDS = ['created', 'removed', ...ImpChangeReasonSchema.options] as const;

const SPAN_NAMES: Readonly<Partial<Record<string, string>>> = {
  booted: 'imp.boot',
  woke: 'imp.wake',
  slept: 'imp.sleep',
  restored: 'imp.restore',
};

const DurationSchema = z.number().nonnegative();

const LifeBodySchema = z.object({
  durationMs: DurationSchema.optional(),
  steps: z.record(z.string(), DurationSchema).default({}),
  trigger: z.string().optional(),
  coldBootReason: z.string().optional(),
});

const DecisionBodySchema = z.object({ decision: z.enum(['admitted', 'refused', 'slept']) });

export function createEventRecorder(): (event: ExportedEvent) => void {
  const meter = metrics.getMeter(METER_SCOPE);

  const transitions = meter.createCounter('imp.lifecycle.transitions', {
    description: 'imp records created, changed or removed, by reason',
  });

  const durations = meter.createHistogram('imp.lifecycle.duration', {
    description: 'how long a boot, wake, sleep or restore took',
    unit: 'ms',
  });

  const decisions = meter.createCounter('imp.governor.decisions', {
    description: 'admissions, refusals and sleeps by the RAM governor',
  });

  const dropped = meter.createCounter('imp.events.dropped', {
    description: 'events in the log that this release of impd cannot read',
  });

  const recordLife = (event: ExportedEvent, kind: (typeof LIFE_KINDS)[number]): void => {
    const parsed = LifeBodySchema.safeParse(event.body);

    if (!parsed.success) {
      dropped.add(1, { ev: kind });

      return;
    }

    const body = parsed.data;
    const spanName = SPAN_NAMES[kind];

    transitions.add(1, { reason: kind });

    if (body.durationMs !== undefined && spanName !== undefined) {
      durations.record(body.durationMs, { reason: kind });

      writeSpan(spanName, event, body, body.durationMs);
    }
  };

  const recordDecision = (event: ExportedEvent): void => {
    const parsed = DecisionBodySchema.safeParse(event.body);

    if (parsed.success) {
      decisions.add(1, { decision: parsed.data.decision });
    } else {
      dropped.add(1, { ev: event.kind });
    }
  };

  return (event) => {
    match(event.kind)
      .with('GovernorDecision', () => {
        recordDecision(event);
      })
      .with('Unreadable', () => {
        dropped.add(1, { ev: 'unknown' });
      })
      .otherwise((kind) => {
        if (isOneOf(kind, LIFE_KINDS)) {
          recordLife(event, kind);
        }
      });
  };
}

type LifeBody = z.output<typeof LifeBodySchema>;

function writeSpan(name: string, event: ExportedEvent, body: LifeBody, durationMs: number): void {
  const tracer = trace.getTracer(METER_SCOPE);
  const startMs = event.atMs - durationMs;

  const span = tracer.startSpan(name, {
    startTime: startMs,
    attributes: {
      ...(event.imp !== null && { 'imp.name': event.imp.name }),
      ...(body.trigger !== undefined && { 'imp.trigger': body.trigger }),
      ...(body.coldBootReason !== undefined && { 'imp.cold_boot_reason': body.coldBootReason }),
    },
  });

  const parent = trace.setSpan(ROOT_CONTEXT, span);
  let stepStartMs = startMs;

  for (const [step, stepMs] of Object.entries(body.steps)) {
    tracer.startSpan(step, { startTime: stepStartMs }, parent).end(stepStartMs + stepMs);

    stepStartMs += stepMs;
  }

  span.end(event.atMs);
}
