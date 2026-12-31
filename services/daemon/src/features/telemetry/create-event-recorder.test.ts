import { expect, test } from 'bun:test';
import { spanExporter } from '@impz/shared/test-utils/register-tracing';
import { startInMemoryMetrics } from '@impz/shared/test-utils/start-in-memory-metrics';
import { createEventRecorder } from './create-event-recorder';

test('it records imp.lifecycle.transitions per kind', async () => {
  const recorded = startInMemoryMetrics();
  const record = createEventRecorder();

  record({ kind: 'created', atMs: 0, imp: null, body: {} });
  record({ kind: 'held', atMs: 0, imp: { name: 'dev' }, body: {} });
  record({ kind: 'held', atMs: 0, imp: { name: 'dev' }, body: {} });
  record({ kind: 'removed', atMs: 0, imp: null, body: {} });

  const points = await recorded.readPoints('imp.lifecycle.transitions');

  expect(points).toStrictEqual([
    { attributes: { reason: 'created' }, value: 1 },
    { attributes: { reason: 'held' }, value: 2 },
    { attributes: { reason: 'removed' }, value: 1 },
  ]);
});

test('it records imp.lifecycle.duration for a boot, a wake, a sleep and a restore alone', async () => {
  const recorded = startInMemoryMetrics();
  const record = createEventRecorder();

  record({ kind: 'booted', atMs: 0, imp: { name: 'dev' }, body: { durationMs: 900 } });
  record({ kind: 'woke', atMs: 0, imp: { name: 'dev' }, body: { durationMs: 40 } });
  record({ kind: 'slept', atMs: 0, imp: { name: 'dev' }, body: { durationMs: 300 } });
  record({ kind: 'restored', atMs: 0, imp: { name: 'dev' }, body: { durationMs: 70 } });
  record({ kind: 'held', atMs: 0, imp: { name: 'dev' }, body: { durationMs: 5 } });

  const points = await recorded.readPoints('imp.lifecycle.duration');

  expect(points).toStrictEqual([
    { attributes: { reason: 'booted' }, value: expect.objectContaining({ count: 1, sum: 900 }) },
    { attributes: { reason: 'woke' }, value: expect.objectContaining({ count: 1, sum: 40 }) },
    { attributes: { reason: 'slept' }, value: expect.objectContaining({ count: 1, sum: 300 }) },
    { attributes: { reason: 'restored' }, value: expect.objectContaining({ count: 1, sum: 70 }) },
  ]);
});

test('it records imp.governor.decisions per decision', async () => {
  const recorded = startInMemoryMetrics();
  const record = createEventRecorder();

  record({ kind: 'GovernorDecision', atMs: 0, imp: null, body: { decision: 'refused' } });
  record({ kind: 'GovernorDecision', atMs: 0, imp: null, body: { decision: 'admitted' } });
  record({ kind: 'GovernorDecision', atMs: 0, imp: null, body: { decision: 'refused' } });

  const points = await recorded.readPoints('imp.governor.decisions');

  expect(points).toStrictEqual([
    { attributes: { decision: 'refused' }, value: 2 },
    { attributes: { decision: 'admitted' }, value: 1 },
  ]);
});

test('it records a span that ends at the event, with each step a child in turn', () => {
  const record = createEventRecorder();

  record({
    kind: 'booted',
    atMs: Date.parse('2026-10-02T12:00:00.900Z'),
    imp: { name: 'dev' },
    body: { durationMs: 900, steps: { 'boot.tap': 100, 'boot.vm': 800 } },
  });

  const spans = spanExporter.getFinishedSpans().map((span) => ({
    name: span.name,
    startMs: span.startTime[0] * 1000 + span.startTime[1] / 1e6,
    endMs: span.endTime[0] * 1000 + span.endTime[1] / 1e6,
    parentSpanId: span.parentSpanContext?.spanId,
    attributes: span.attributes,
  }));

  const rootSpanId = spanExporter.getFinishedSpans().at(-1)?.spanContext().spanId;

  expect(spans).toStrictEqual([
    {
      name: 'boot.tap',
      startMs: Date.parse('2026-10-02T12:00:00.000Z'),
      endMs: Date.parse('2026-10-02T12:00:00.100Z'),
      parentSpanId: rootSpanId,
      attributes: {},
    },
    {
      name: 'boot.vm',
      startMs: Date.parse('2026-10-02T12:00:00.100Z'),
      endMs: Date.parse('2026-10-02T12:00:00.900Z'),
      parentSpanId: rootSpanId,
      attributes: {},
    },
    {
      name: 'imp.boot',
      startMs: Date.parse('2026-10-02T12:00:00.000Z'),
      endMs: Date.parse('2026-10-02T12:00:00.900Z'),
      parentSpanId: undefined,
      attributes: { 'imp.name': 'dev' },
    },
  ]);
});

test('it puts the trigger and the cold boot reason on the span', () => {
  const record = createEventRecorder();

  record({
    kind: 'woke',
    atMs: 0,
    imp: { name: 'dev' },
    body: { durationMs: 40, trigger: 'exec', coldBootReason: 'no-snapshot' },
  });

  const attributes = spanExporter.getFinishedSpans().map((span) => span.attributes);

  expect(attributes).toStrictEqual([
    { 'imp.name': 'dev', 'imp.trigger': 'exec', 'imp.cold_boot_reason': 'no-snapshot' },
  ]);
});

test('it records no span for an event without a duration', () => {
  const record = createEventRecorder();

  record({ kind: 'booted', atMs: 0, imp: { name: 'dev' }, body: {} });

  expect(spanExporter.getFinishedSpans()).toStrictEqual([]);
});

test('it records each event that it cannot read in imp.events.dropped alone', async () => {
  const recorded = startInMemoryMetrics();
  const record = createEventRecorder();

  record({ kind: 'woke', atMs: 0, imp: { name: 'dev' }, body: { durationMs: 'soon' } });
  record({ kind: 'GovernorDecision', atMs: 0, imp: null, body: { decision: 'postponed' } });
  record({ kind: 'Unreadable', atMs: 0, imp: null, body: {} });

  const points = await recorded.listPoints();

  expect(points).toStrictEqual([
    { name: 'imp.events.dropped', attributes: { ev: 'woke' }, value: 1 },
    { name: 'imp.events.dropped', attributes: { ev: 'GovernorDecision' }, value: 1 },
    { name: 'imp.events.dropped', attributes: { ev: 'unknown' }, value: 1 },
  ]);
});

test('it leaves out the event of a feature', async () => {
  const recorded = startInMemoryMetrics();
  const record = createEventRecorder();

  record({ kind: 'lease-renewed', atMs: 0, imp: { name: 'dev' }, body: { durationMs: 40 } });

  const points = await recorded.listPoints();

  expect(points).toStrictEqual([]);
});

test('it stays inert without a registered meter provider', () => {
  const record = createEventRecorder();

  expect(() => {
    record({
      kind: 'booted',
      atMs: 0,
      imp: { name: 'dev' },
      body: { durationMs: 900, steps: { 'boot.vm': 900 } },
    });
  }).not.toThrow();
});
